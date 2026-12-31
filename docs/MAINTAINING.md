# Maintaining the playground

Notes for the people who build and release this repository. Building it needs a
checkout of the Yurt kernel, which is not public, next to this one
(`../yurtos-kernel`, at the `kernelWasm.rev` that `artifacts/pins.json` names).
Everyone else should use the hosted page or the releases: they are the supported
way to run the playground.

## What to release

Build and publish only what the fix needs.

| What was fixed                  | What is built and published                                                                           |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Page or docs                    | nothing; deploy                                                                                       |
| An ordinary package             | that package                                                                                          |
| A package that a snapshot holds | that package, and only [the snapshots that hold it](#after-a-package-only-the-snapshots-that-hold-it) |
| A package that the image holds  | that package, the image, and the snapshots made from it                                               |
| Python                          | its packages together (`python-set`: they share one interpreter), and the snapshots that hold them    |
| Kernel                          | the kernel, the CLI packed again, the snapshots; no package                                           |
| The SDK's libraries             | the SDK, the packages with a copy of them, and the programs that need the fix                         |
| The SDK's tools or scripts only | the SDK                                                                                               |

There are three ways to release:

- **Page or docs:** merge, then [deploy](#previews).
- **Packages:** yurt-packages' `publish-package.yml`, one run for each package
  (`python-set` is one run). Then, if a snapshot holds the package,
  [capture that snapshot again](#after-a-package-only-the-snapshots-that-hold-it).
- **Kernel, runtime, image or SDK:** [a train](#releasing-a-train).
  `--kernel-only` takes kernel fixes alone, and `--browser-only` leaves out the
  desktop app and the CLI. A new SDK has
  [its own steps](#a-train-with-a-new-guest-sdk).

## Local development

`deno task` lists the tasks. `scripts/serve.ts` serves the page with the
cross-origin isolation headers it needs; `scripts/install-pinned-artifacts.sh`
fetches the pinned kernel and images into `artifacts/`. CI
(`.github/workflows/ci.yml`) is the gate: `deno fmt --check`, `deno lint`,
`deno check`, and the tests. The pre-commit hook (`scripts/install-hooks.sh`)
runs the fast tests.

## Previews

A merge to main deploys nothing. The site deploys only when asked: a dispatch of
`.github/workflows/deploy-pages.yml` from main publishes production,

```sh
gh workflow run deploy-pages.yml --ref main
```

and runs queue one at a time, so the newest dispatch lands last. When CI passed
every test on that commit, on main or in the merged pull request, the deploy
runs only the tests CI cannot (`scripts/deploy-tests-plan.sh`; the run's summary
says which). Any doubt, a preview and a rerun run them all, and so does
`-f all_tests=true`. If a test fails in such a short run, use "Re-run all jobs",
not "Re-run failed jobs". To try a branch on a real device before it merges,
publish it as a preview. There are two kinds.

- **GitHub Pages, for UI changes:** the page, the terminal, layout, text, the
  notebook pages. Use it by default.
- **Cloudflare Pages, for header, security and isolation changes:** anything
  that touches `_headers`, the CSP (`src/csp.ts`), Permissions-Policy,
  COOP/COEP, the service workers or the snapshots. Only Cloudflare serves the
  production headers.

### GitHub Pages

```sh
gh workflow run preview-gh-pages.yml --ref main -f ref=<branch>
gh workflow run preview-gh-pages.yml --ref main -f ref=<branch> -f remove=true
```

The first builds and verifies the branch as the production deploy does (the same
pinned inputs and checks) and publishes it to the `gh-pages` branch under
`preview/<folder>/`, at
`https://yurtos.github.io/yurt-playground/preview/<folder>/`: the branch name
lowercased, each run of other characters than letters and digits one hyphen,
none leading or trailing (`agent/foo_Bar` → `agent-foo-bar`); a folder that
holds another branch's preview is refused. It runs only when dispatched from
main. The run waits until Pages serves the new build and links it in its
summary. The second deletes that folder. Neither touches anything else on
`gh-pages` (the release notes, `ci/`, other previews), and `main` is refused.
The branch must contain the preview build (`--gh-pages-preview`, this section's
change): merge main into an older branch first.

What a GitHub Pages preview is not:

- GitHub Pages sends no headers. Cross-origin isolation comes from a service
  worker (`scripts/gh-pages-preview/`): a page's first visit registers it and
  reloads once. (A browser that opened a Notebook page on a preview built before
  JupyterLite's worker was turned off keeps that worker on `jupyter/`; clear the
  site's data once.) The CSP is a `<meta>` in each page, without
  `frame-ancestors` and with none for the workers, and there is no
  Permissions-Policy. JupyterLite's own service worker is turned off there, so
  it cannot take `jupyter/` from the isolation worker. **Do not use a GitHub
  Pages preview to test security or isolation changes.**
- It has only the desktop snapshot, for the 1 GB site limit: a desktop browser's
  Notebook and Lab pages require it, and every other page boots the image as it
  does when no snapshot is pinned (a phone and a tablet, Go, Playwright). A
  preview is about 375 MB (the image parts, the kernel, Python, JupyterLite, the
  agent's runtime, the desktop snapshot); the other three snapshots would be 380
  MB more.
- Every preview shares the origin `https://yurtos.github.io` with the others,
  the release notes and the other YurtOS repositories' Pages sites
  (yurt-packages, yurt-crates). So their storage is shared (the saved sandboxes,
  the agent's downloaded model, and the OpenRouter key the agent keeps in
  `localStorage`: any page there can read it), and the CSP's `'self'` admits
  scripts, workers and requests from all of them. Do not enter a real key on a
  preview.
- Pages' CDN caches each file for 10 minutes: after a republish, reload hard or
  wait.

Clean up. The publish refuses a site over 900 MB, so a third preview needs an
old one removed. List them, then remove those whose branch is merged or gone:

```sh
gh api repos/YurtOS/yurt-playground/contents/preview --jq '.[].name'
gh workflow run preview-gh-pages.yml --ref main -f ref=<branch> -f remove=true
```

A removed preview stays in the `gh-pages` history; identical files across
previews (the same pins) are stored once. If that history ever grows too large,
rewriting `gh-pages` is the owner's call: the release notes live there too.

### Cloudflare Pages

```sh
gh workflow run deploy-pages.yml --ref main -f ref=<branch>
```

It builds that branch exactly as the production deploy does (the snapshot
included), always runs every test, and publishes it on Cloudflare. Open the
deployment's own hash URL (`https://<hash>.yurt-playground.pages.dev`, "This
deployment alone" in the run's summary), not the branch alias: a branch alias
was blocked by name by an ISP's filter, and a phone hung on it. The alias is the
branch name lowercased, every other character a hyphen, cut to 28 characters,
with no leading or trailing hyphen (`agent/foo_Bar` → `agent-foo-bar`).
Production is never the target: the preview path refuses `main` and the Pages
project's production branch. Run it from main (`--ref main`), not from the
branch: a branch older than this preview mode carries the old workflow, which
deploys to production. Cloudflare previews carry the production headers
(`dist/_headers`: the CSP and cross-origin isolation).

## Rolling back production

Production is whatever the last production deploy published. Only a dispatch of
`deploy-pages.yml` from main with no `ref` makes one (`scripts/deploy-target.sh`
decides), and it builds the commit main pointed at when it was dispatched
(`GITHUB_SHA`). The workflow has no input that names a commit: `ref` takes a
branch and publishes it only as a preview, never main, and a dispatch from a tag
or any ref that is not a branch is refused. So the current workflow cannot put
an older commit back into production. Do not try it by dispatching from a branch
at an old commit either: a commit from before the preview mode (#269) runs its
own, older workflow, which is written to publish that branch to production.
There are two ways back.

- **Fast: Cloudflare's rollback.** First cancel every `deploy-pages.yml` run
  that has not completed (`gh run list -w deploy-pages.yml`, any status but
  `completed`, then `gh run cancel <id>`): a production one would publish main's
  head over the rollback, and cancelling a preview does no harm. Then, in the
  Cloudflare dashboard, open the Pages project that serves
  `yurt-playground.pages.dev`, then its deployments list, and choose _Rollback_
  on an earlier production deployment. Cloudflare serves that deployment's files
  again, as they were built; nothing is rebuilt. Who has dashboard access to
  that project: _owner to fill in_. Main still holds the bad change, so the next
  production dispatch publishes it again: follow up with a revert before anyone
  deploys.
- **Through main: a revert.** Open a pull request that reverts the change, let
  its CI pass, merge it, then dispatch production
  (`gh workflow run deploy-pages.yml --ref main`). That takes up to about 20
  minutes: PR CI takes about 10, and the deploy about 10 when it runs every
  test, less when CI already passed them.

Then check what production serves. `integrity.json` names the commit the live
site was built from:

```sh
curl -fsS https://play.yurtos.com/integrity.json | jq -r .commit
```

After a revert and a deploy it is main's head; after a Cloudflare rollback, the
commit of the deployment you rolled back to. Cloudflare switches a few seconds
after the deploy says it is complete, so check again if the first answer is the
old one. The `--check` mode of `scripts/release-playground.sh` compares the same
commit, and the site's `pins.json`, with main. After a Cloudflare rollback its
`deployed commit` row reads stale until the revert is merged and deployed, and
so does `deployed pins` if the change you rolled back moved
`artifacts/pins.json`.

The agent's models and prompts, `config/agent-models.json`, are part of the
site: the static build copies the file in and the page reads it from its own
origin (`src/agent_models_config.ts`). Changing the agent config therefore needs
a deploy, like any change to the page; merging it changes nothing live, and a
rollback takes it back with the rest of the deployment.

One input changes the live page with no deploy, and neither path above rolls it
back: YurtOS/yurt-packages, whose published copy on Cloudflare
(`https://packages.yurtos.com/`) the page reads live for every install
(`PACKAGE_REPO_URL` in `src/packages.ts`): `pkg install`, and the Python the
page asks the index about. That is on purpose: a published package is available
at once. A pinned snapshot is refused once the index no longer offers the
releases in it (see [Snapshots](#snapshots)). Undo it in yurt-packages, and see
that its `mirror.yml` ran after it: that workflow copies main to Cloudflare
after each Release run and once a day, and can be dispatched. A rolled-back page
reads the index as it is now, not as it was when the page was built, so try a
`pkg install` on it after a rollback. A page from before the packages moved to
Cloudflare (#591) installs nothing in a sandbox that a later page saved, until
the page goes forward again.

## Releasing a train

A release of the page, kernel, images, desktop app and CLI together is one
train, `playground-<YYYY.MM.DD>-<kernel rev>`, cut by
`scripts/release-playground.sh`: it dispatches yurt-sandbox's release workflows
from exact commits, generates `artifacts/pins.json` from what they published,
verifies it, and asks before merging the pin PR that deploys the page. The pin
PR also runs the desktop app's acceptance test
(`.github/workflows/desktop-acceptance.yml`, one Linux x86_64 leg, on every pull
request except docs-only ones) against the pinned host, so a broken app shows
before the merge; the installers stage after the deploy still builds the real
ones and runs the test on macOS too. `--validate` builds everything and
publishes nothing; `--pins-only` regenerates the pins from releases cut by hand.

A train is finished only when every step here is done. The script does steps 1
and 4; the others are by hand, and nothing checks them yet:

0. Before the train, publish the packages that its images install, and the
   wheels for a new Python build (yurt-pypi, then the wheels page in
   yurt-packages): the images and the scorecard take both from the live index.
   Take a kernel commit whose heavy test tier passed, and set `YURT_KERNEL_ROOT`
   to a clean checkout of it for every playground command, the commit hooks
   included. A kernel that changes what a sealed sandbox holds needs a new
   `SEAL_VERSION`.
1. Run `scripts/release-playground.sh` up to its question: the releases, the pin
   PR and the snapshots. Rust's snapshot is captured by hand (see
   [Snapshots](#snapshots)). `scripts/measure-boot.ts` prints each snapshot's
   `peakRendererMiB`; copy it to `restorePeakMiB` in the pins.
2. Write the release notes: a new entry at the top of `index.html` on the
   `gh-pages` branch, plus its Upcoming and Packages parts when they changed.
   Claim only what the train's own releases hold.
3. Publish the copyleft source release, `gpl-sources-<train>`, and point the
   page's footer at it (see the end of this section).
4. Merge the pin PR and deploy, then run `scripts/release-playground.sh --check`
   and start a sandbox on the live page, <https://play.yurtos.com>. Check that
   address, not `yurt-playground.pages.dev`: some internet providers block
   `pages.dev` sites.
5. Update the Docker Hub image `yurtos/yurt`. In yurt-sandbox, redo both notices
   files for the train's `yurt-cli-<train>` release
   (`docker/yurt/THIRD_PARTY_NOTICES.md` and
   `docker/yurt/aot/THIRD_PARTY_NOTICES.md`; the build refuses a release they do
   not name) and merge that. A `--browser-only` train has no CLI release and
   skips this step. Then, with the owner's OK, run
   `gh workflow run docker-base-image.yml -R YurtOS/yurt-sandbox --ref main -f cli_release=yurt-cli-<train> -f push=true`.
6. Publish the Docker Hub image `yurtos/yurt-server`, the self-hosted server.
   Its notices come from the release of step 3 and its license texts from the
   image of step 5, so both come first; `server/THIRD_PARTY_NOTICES.md` needs no
   change for a new train. The run stops if either is missing. With the owner's
   OK for the push, run
   `gh workflow run server-image.yml --ref main -f push=true` after the merge of
   step 4: it builds main's page with the train's pins, runs the image in a
   browser on both architectures and tags it `<train>` and `latest`. A tag is
   never replaced: after a fix to the page, add `-f revision=2` for the tag
   `<train>-2` (then 3, and so on) and `latest`. Run it once every change to the
   page that this release should have is on main. If a push fails, run it again;
   refused because the tag is there, check by hand that `latest` has the same
   digest. A `--browser-only` train publishes it too.

   Two settings are the owner's, once. The environment `dockerhub` of this
   repository, limited to main, holds `DOCKERHUB_USERNAME` and
   `DOCKERHUB_TOKEN`; keep them out of the repository's own secrets, because it
   is public. And Docker Hub's immutable tags in `yurtos/yurt-server`, for those
   that start with `playground-`: the workflow looks before it pushes, but only
   Docker Hub can rule out that someone else replaces a tag. `latest` stays
   movable.
7. When there is a new guest SDK or Yurt Rust release, update `yurtos/yurt-sdk`
   too, in yurt-sandbox: pin it in `docker/yurt-sdk/PINS`, move the playground
   image that `docker/yurt-sdk/test_image.py` boots to the train's, then run
   `sdk-image.yml` with `push=true`.
8. When the kernel or the CLI changed, rebuild the PoC image `yurtos/yurt-poc`
   on the train's releases, with the owner's OK for the push. YurtOS/poc's
   `viber/poc/docker/BUILD.md` has the steps: `viber-aot.yml` with the train's
   `cli_release`, `viber/poc/install/make-bundle.sh` for each architecture, a
   `viber-bundle-<version>` release, a PR that pins it in `docker/BUNDLE` and
   `docker/BASE` (merged with a merge commit), then yurt-sandbox's
   `docker-images.yml` with `poc_ref`, `bundle_tag`, `base_digest` and
   `push=true`.

   A push sets the Docker Hub pages from the README files. After a change to a
   README alone (yurt-sandbox `docker/yurt/README.md` or
   `docker/yurt-sdk/README.md`, poc `viber/poc/docker/README.md`), run
   `dockerhub-describe.yml` in yurt-sandbox: `repositories=yurt-sdk`, or
   `repositories=yurt and yurt-poc` with `poc_ref` set to poc's main SHA.
9. Test what users get, after the deploy and the image pushes. Run each check on
   arm64 (the Mac, with colima) and on x86_64 (a small Linux VM, deleted right
   after). Write down pass or fail and the measured numbers for each check and
   machine:
   - **The live page** (<https://play.yurtos.com>): `--check` passes, a sandbox
     starts, and the terminal runs the `pip install` check below.
   - **The CLI**, installed from the train's `yurt-cli-<train>` release: a
     sandbox starts and runs the `pip install` check.
   - **`yurtos/yurt`**: `docker pull` the new tag, start a sandbox in it, and
     run the `pip install` check.
   - **`yurtos/yurt-server`**: start it, sign in, start a sandbox and run a
     command.
   - **`yurtos/yurt-sdk`**: build a small C program and a small Rust program and
     run each in a sandbox.
   - **`yurtos/yurt-poc`**: follow its README. `POST /start` twice: all three
     mocks answer both times. Record the time for the first set, the second set,
     and a mesh of two nodes to be ready.
   - **`pip install` check:** install several packages that carry native
     extensions (`.so` files), import each and call into it, then install one
     package Yurt does not support and check that it fails with a clear message.
   - **New packages:** after publishing one, install it from the live index as a
     user would and run it.
   - **Older Linux:** after a new guest SDK or Rust release, its Linux archives
     pass `scripts/check-bundle-floor.sh` in yurt-toolchain on both
     architectures. On the Mac the x86_64 archive is checked statically only, so
     run it again on the x86_64 VM.
   - **The public docs:** follow [Build your own service](BUILD_YOUR_OWN.md) as
     written on the new images (Python, Go and Rust, checkpoint and three
     restores), and the `yurtos/yurt-sdk` and `yurtos/yurt-poc` Docker Hub
     pages. Update their printed outputs, versions and timings to what the run
     shows, and [Known limits](KNOWN_LIMITS.md) and the README's "Installing
     more" when a limit changed. `yurtos/yurt-sdk`'s image test runs its
     README's `sh` blocks as written, so a README change there must keep them
     runnable. Public docs link only public repositories (yurt-playground,
     yurt-packages).
10. Measure the release quality scorecard and record it on the GitHub Project
    "Release quality scorecard": `scripts/quality/run.sh OUTDIR`, with `YURT`
    set to the train's CLI and a private `YURT_HOME` (the script says how). It
    reports the pass rate of the PyPI top 150, the npm top 61 and the
    shell/userland suite, plus timings. Add the latest LTP nightly result (its
    cases run and passed) and the agents (`pkg install gemini-cli`, then
    `gemini --version`). Compare with the previous train's rates and file each
    new failure as an issue on that Project. On 2026-12-30 (train
    `playground-2026.12.29-7753e7c`) they were PyPI 138 of 150 (soupsieve's
    import check needs bs4), npm 57 of 61, shell 59 of 63 (no `flock` or
    `mkfifo` applet, and `timeout` does not exit with 124).
11. When a number or a fact on <https://yurtos.com> changed, update it in
    YurtOS/yurtos-site (`public/index.html`, and `onepager/CLAIMS.md` for the
    onepagers) and deploy by hand, with the owner's OK:
    `scripts/check-csp-hash && npx wrangler@4 deploy`. Merging does not deploy
    it.

`--browser-only` cuts a train for the page alone, in about 30 minutes instead of
one to two hours: the kernel wasm, the image and the Python seal, the pin PR and
the deploy, but not yurt-sandbox's desktop host and CLI or the desktop
installers. The desktop host and CLI pins are carried through unchanged, with
the kernel rev and the train they were built for (`desktopHost.kernelRev`,
`desktopHost.train`). The home page's download links resolve to the newest
`desktop-<train>` release, which bundles its own kernel, image and runtime, so
they keep serving the last full train's app. A desktop host boots only a kernel
wasm of its own kernel rev, so `scripts/install-desktop-host.sh` and
`scripts/build-desktop.sh` refuse to pair the carried host with the new kernel
pin: no desktop app is built from a browser-only train's pins. Nothing tests the
new image on the new kernel natively either (the image's smoke boots it through
the pinned CLI, which carries its own older kernel), so cut a full train before
many browser-only ones pile up. `--check` shows the desktop app as `BEHIND` (not
`STALE`) until the next full train, which pins its own host and CLI and cuts the
installers again. Leave yurt-sandbox's `scripts/desktop-host-pins.env` at the
desktop's train meanwhile: it describes the host, not the page.

`--kernel-only --kernel-sha SHA` cuts a train that takes kernel fixes and
nothing else that main has since the last one. Make a branch of yurtos-kernel at
the pinned kernel (`kernelWasm.rev`, a released `kernel-v*`), put the reviewed
fixes on it, push it, and dispatch the full CI tier on it
(`scripts/verify-full-tier.sh SHA` prints the commands). Only the kernel's
system calls and network may change (`packages/kernel/src/dispatch` and `net`);
fixes elsewhere, and any kernel-only train after a browser-only one, need a full
train. The image and the seal stay, and the host and CLI of the pinned train are
repacked with the new kernel, not compiled: yurt-sandbox's
`scripts/repack-desktop-host.sh` refuses when the fixes also change what the
runtime takes from the kernel crate, and yurt-sandbox's own sources must be as
they were for that train. The train compares those sources before its first
dispatch and stops there, with the changed files, before it cuts a kernel
release: cut a full train, or pass an earlier yurt-sandbox commit with
`--sandbox-sha`. The packages, the snapshots and the installers are made and
tested as for a full train, and the steps above are the same. The fixes must
also reach yurtos-kernel main, or the next full train loses them. When a newer
guest SDK is out, pass `--accept-sdk-drift`: this train builds nothing with it.

Before its first dispatch, a new train (a browser-only one included, not a
`--resume` or `--pins-only`) checks the guest SDK its kernel rev pins
(`guest_sdk_release` in yurtos-kernel's `toolchain/sdk.lock`, `rust_release` in
`toolchain/yurt-rust.lock`), with `scripts/lib/sdk-drift.sh`. These are `DRIFT`
rows, and stop the train; each has its own remedy, printed with the rows:

- `newer sdk`: a published guest-sdk release newer than the pin (open
  yurt-toolchain issues that name its version show as "blocked by #N"). Bump
  `toolchain/sdk.lock` in yurtos-kernel.
- `released fixes`: commits in the newest release's musl that the pinned one
  lacks (every one but merges and `docs`, `test`, `ci`, `chore`, `style` or
  `refactor` subjects: the fix behind the failed train had a plain subject, no
  `fix:`). The same lock bump.
- `syscall ids`: an id the SDK's generated `yurt_syscall_ids.h` and the kernel's
  `abi/contract/yurt_syscall_ids.rs` name differently. Fix the header in
  yurt-toolchain or the kernel contract; a lock bump clears it only if the new
  SDK's header no longer conflicts. (Today's 0x101d4, `GETHOSTNAME` in the SDK,
  is a dead define no SDK object uses, removed in SDK 0.0.47.)
- `?`: an input could not be read (gh auth, the network, a missing tag, release
  or file). The train fails closed.

Fix the cause, or run the train anyway with `--accept-sdk-drift "<reason>"`,
which records the reason and the rows in the train's state file (`sdk_drift`).
The same kind of commits on yurt-toolchain, yurt-musl and yurt-rust main that no
release has yet are `WARN` rows: printed, but they stop nothing and record
nothing (otherwise every train would stop whenever an SDK repository's main
moved). Ids on one side only, the kernel's ABI commits since the kernel rev the
SDK was qualified on and, with `--image-release`, a note that the hand-cut
image's own SDK is not checked, are `info`. `--check` shows the same rows for
yurtos-kernel main; `DRIFT` and `?` make it exit 1, `WARN` does not. This exists
because a train failed on a libc bug (a `pkg update` Bus error) that yurt-musl
had fixed weeks earlier, in releases the kernel did not pin.

Each train also needs its own copyleft source release, `gpl-sources-<train>` in
this repository. It holds the corresponding source of the GPL, LGPL and MPL
components in the train's images and snapshots, plus a `THIRD_PARTY_SOURCES.md`;
the `gpl-sources-playground-2026.11.17-cb7a4b7.4` release shows the layout. Cut
it once the train's snapshots are pinned on the pin PR, before the merge, and
point the footer's "Third-party licenses and source" link in `public/index.html`
at it in the same PR (README's License section links the list of all such
releases and needs no change). Nothing generates that release or checks the
link's train yet.

Create it with `gh release create … --latest=false`. The train's desktop release
must stay the one GitHub marks Latest: `yurt pull playground` finds the newest
train from the `releases/latest` redirect, without the rate-limited API, and
stops with an error naming any other Latest.

### A train with a new guest SDK

The kernel pins a guest SDK, so a new SDK is more than a kernel lock bump. It is
not a rebuild of everything: a program built with an older SDK keeps running
until the kernel drops something it uses. The kernel's CI looks for that: it
checks the imports of every published package, and runs the slim image that
`test-fixtures/slim-image.lock` pins. Rebuild three kinds of package, and no
others:

- those that hold a copy, or a build of their own, of an SDK file the new SDK
  changed;
- those the fix is for;
- those with an import the new kernel no longer has. The kernel's CI names them
  and stays red until they are published, so rebuild and publish them before the
  train, as steps 6 and 7 do.

The first list comes from the two SDK releases, unpacked, and the published
packages, in a new directory outside this checkout (about a minute, 5 GB of
disk). The fetch script is on yurtos-kernel's main:

```sh
packages=$(mktemp -d)
deno run -A ../yurtos-kernel/scripts/fetch-published-packages.ts "$packages"
deno run --allow-read scripts/sdk-rebuild-list.ts <old-sdk> <new-sdk> "$packages"
```

For the packages built with SDK 0.0.65, the change to 0.0.66 named `clang` and
`flang`. A library marked `own build` cannot be compared with the new SDK's:
rebuild its package once, for it stays on the list. After a new `flang`, run it
again with the old and the new `flang` package in place of the SDKs:
`reference-lapack` holds a copy of the Fortran runtime.

The order, with the 2026-12-27 train (SDK 0.0.65) as the example:

Before the train:

1. Publish the SDK: yurt-toolchain's
   `docs/linux-host-floor-release-cookbook.md`, steps 0, g and f2 (4 h 37 min
   for 0.0.65). Merge everything it should carry first: a fix that misses it
   needs another one.
2. Bump the kernel's `toolchain/sdk.lock` and `toolchain/yurt-rust.lock`, and
   the SDK pins in yurt-ports.
3. Publish the packages the image's smoke test installs from the live index and
   that this train needs in a new version (`pkg`, `gemini-cli`), and those with
   an import the new kernel dropped. The image build fails at its end without
   the first, the kernel's CI without the second.
4. Run the ports' own guest tests, `libffi`'s above all, on the kernel the train
   will pin. On 2026-12-27 they ran after the deploy, and found that `fork()`
   inside a libffi or `ctypes` callback, which the train before could do, traps
   (yurtos-kernel#3335).

Then the train, as above. After its deploy:

5. Release yurt-node, and merge yurtos-x86's pins. Pin both in yurt-ports, and
   move its `.github/ci-pins.env` (kernel, CLI and image) to the train. Do that
   before step 7: LAPACK is built inside that CLI and image, and yurt-packages
   refuses its pin if those lines change afterwards.
6. Rebuild the packages on the lists above with the new SDK, and test each
   archive in a sandbox of the train's CLI (before the train, of the pinned one)
   before it is published. Give a rebuild the next `yurt_N`; `pkg` does not rank
   a bare number (`3`) above a `yurt_N`.
7. Publish them with yurt-packages' `publish-package.yml`, one run at a time,
   from a commit on yurt-ports main (`ports_sha`), with `allow_new_build=true`
   for a rebuild of a published version. Most take 8 to 13 minutes, the Python
   set 50, LAPACK an hour. The order matters for these: `binaryen`,
   `yurt-wasm-postlink`, `clang`, `flang`, then `reference-lapack`; then pin
   that LAPACK in yurt-packages (`pins/reference-lapack.json`), and publish the
   Python packages together as `python-set`. yurt-packages' README has each
   package's rules.
8. Install what was published from the live index in a sandbox, and use it:
   build a C++, a Fortran and a `pip install --no-binary` program. `pkg` has no
   upgrade yet, so take a sandbox that does not hold the old build.
9. Capture and pin the [snapshots](#snapshots) again, last: they hold the
   published Python, Node and tools. Until then the page keeps restoring the
   sealed old releases, so yank none of those.
10. Move the other pins to the train: yurt-pypi, the kernel's
    `test-fixtures/slim-image.lock` and `cpython-stage.lock`, and the Docker
    images of steps 5 to 8 of [Releasing a train](#releasing-a-train).

Packages published after the last source release need a new
`gpl-sources-packages-<date>` release in yurt-packages, for the same reason as
the train's.

### After a train: Homebrew and apt

**Homebrew.** `brew install yurtos/tap/yurt` installs what
[homebrew-tap](https://github.com/YurtOS/homebrew-tap)'s formula names. After
the desktop release is published, run `scripts/bump.sh <train>` there, open a
pull request, and merge it when its CI has installed the formula and run a
sandbox on a Mac.

**apt.** The desktop release is an apt source itself: `release-desktop.yml`
signs an index of its `yurt-*.deb` files (`scripts/apt-index.sh`), so there is
nothing to do per train but check it, as root in a clean Debian or Ubuntu
container (a user puts `sudo` before `curl`, `tee` and `apt`):

```sh
U=https://github.com/YurtOS/yurt-playground/releases/latest/download
apt update && apt install -y curl ca-certificates
curl -fsSLo /usr/share/keyrings/yurt-archive-keyring.asc $U/yurt-archive-keyring.asc
echo "deb [signed-by=/usr/share/keyrings/yurt-archive-keyring.asc] $U/ ./" |
  tee /etc/apt/sources.list.d/yurt.list
apt update && apt install yurt
```

The source always holds the newest train only, so `apt install yurt` needs an
`apt update` after a new one. Two trains of one day are ordered by their
revision, in apt and in Homebrew: a second one whose revision sorts lower is not
offered as an upgrade.

It is on once `apt/yurt-archive-keyring.asc`, the public key, is in this
repository. The private key is the owner's: the secret `APT_SIGNING_KEY` of the
environment `apt-signing`, limited to main, with an offline copy. Users have the
public key installed, so losing or replacing it breaks their updates. Do not
publish a desktop release under another Latest, and do not remove the Latest
release: it is the source.

## The network relay

The in-tab sandbox reaches the internet only through the relay in `relay/`
(#380), and only when its user turns "Network" on. The page offers the toggle
only when `NETWORK_RELAY` in `src/network_config.ts` names a relay. It names the
deployed Worker, `https://yurt-relay.ofersa.workers.dev` (from `relay/`, origins
`https://yurt-playground.pages.dev` and `https://play.yurtos.com`); null turns
the network off for the whole site. Someone running their own page and relay
sets both from the environment instead:
[SELF_HOSTED_RELAY.md](./SELF_HOSTED_RELAY.md).

To set one up from scratch:

1. Create a Turnstile widget in the Cloudflare dashboard for the site's
   hostnames (mode Managed or Invisible). It gives a site key and a secret key.
2. Deploy the Worker from `relay/`: `wrangler secret put RELAY_SECRET` (at least
   32 random characters), `wrangler secret put TURNSTILE_SECRET` (the widget's
   secret key), set `RELAY_ORIGINS` in `relay/wrangler.toml` to the site's exact
   origins, keep its `TOKEN_LIMITER` rate limiting binding, then
   `wrangler deploy`. Until all four are there the Worker answers 503 to
   everything.
3. Set `NETWORK_RELAY` in `src/network_config.ts` to the Worker's URL and
   `TURNSTILE_SITE_KEY` to the widget's site key. The build ships both as
   config/network.json and admits the relay (`connect-src`) and Turnstile
   (`script-src`, `frame-src`) in the site's policy.
4. Deploy the site, and check one token on a preview first: the page is
   cross-origin isolated, and Turnstile's frame has to load under it.

Who can use it: `/token` answers only pages on `RELAY_ORIGINS` whose visitor
passed Turnstile (the relay checks each answer with Cloudflare's siteverify,
which must name one of those origins' hostnames and the widget's action
`relay-token`; the Worker refuses Cloudflare's test secrets), at most 10 tokens
a minute per caller. A token the page cannot get within 30 s fails the connect
that asked for it. A caller is an IPv4 address or an IPv6 /64 (an IPv6 address
that carries an IPv4 one counts as that); the relay counts per isolate,
`TOKEN_LIMITER` per Cloudflare location. A token works only from the exact
address it was issued to, for 20 minutes, and its connections end with it. The
page asks for a new token at the first use after a quarter of one's life, and
uses the old one meanwhile up to half its life: a connection gets 10 minutes at
least, and the first one after a few idle minutes does not wait for the check.

Limits: 16 connections and 1 GiB per token; 32 connections and 2 GiB an hour per
caller; 120 `/dns` questions a minute per token and 600 per caller; 5 minutes
idle. Bytes from pages that their servers have not taken are capped at 4 MiB per
connection and 16 MiB per caller (past these that connection is cut), and 64 MiB
in all (past this the caller holding the most is cut, a tie going to the one
whose write has waited longest); a write a server does not take within 45 s ends
its connection. Downstream, the relay sends `seq <nonce>` every 256 KiB; the
page answers `ack <nonce>`, in order, once its guest has read that far, which
proves the bytes arrived. The server's bytes run at most 2 MiB ahead of that and
a page that acknowledges nothing for 5 minutes is cut. A caller past 16 MiB
unacknowledged loses its largest connection; past 32 MiB in all, the caller
holding the most is cut, a tie going to the one longest without an
acknowledgement. All of these are counted per isolate: exact counts across
isolates would need a Durable Object.

A browser that reaches the relay over IPv4 for one request and IPv6 for the next
gets a token refused (401): its connects then fail until the next token.

Locally,
`RELAY_SECRET=<32+ characters> RELAY_ORIGINS=http://127.0.0.1:4173 TURNSTILE_SECRET=<secret> deno run
--allow-net --allow-env relay/deno.ts`
runs the same relay; `deno run -A tests/network_e2e.ts` runs curl and pip
through one in Chrome, with Cloudflare's always-pass Turnstile test keys. It
needs the internet, so it is not a CI scene.

### Sites behind Cloudflare: the container

A Worker's `connect()` cannot reach Cloudflare's own addresses. So the relay
(`relay/container.ts`) sends connections to those addresses, and only those,
through a small Cloudflare Container that makes the TCP connection. PyPI
(Fastly), GitHub and the rest go straight out as before, and neither way stands
in for the other. Tokens, Turnstile, allowed ports and every limit above are
checked in the relay first. The containers belong to a Worker of their own,
`yurt-relay-containers` (`relay/container_worker.js`), which has no public
address: only the relay can reach it. A container runs one file,
`relay/egress.cjs`, which connects only to Cloudflare's networks on the relay's
ports and looks up no names. The relay run with Deno needs no container.

- **Limits:** two containers of 128 connections each, and at most 32 of one
  caller in each. The second starts when the first is full. Past these a new
  connection is refused at once ("connection refused" in the sandbox). A server
  that takes and sends nothing for a minute while bytes wait for it loses its
  connection. When the page has left, it has a minute for these bytes in any
  case.
- **Sleep:** a container starts with the first connection that needs it, which
  waits for the start, and stops a few minutes after the last one ends.
- **Cost** (Cloudflare's prices on 2026-12-30): it needs the Workers Paid plan.
  That includes about 100 hours a month of one running container; after that, at
  most about $0.007 an hour for each, plus outgoing traffic past the plan's
  allowance.
- **Beta:** `scheduling_policy = "durable_object"` in
  `relay/wrangler.containers.toml` is a public beta at Cloudflare and may
  change.

Cloudflare's networks are listed in `relay/container.ts` (IPv4 only, like the
relay). A network missing there is refused, as before. Compare the list with
Cloudflare's before a deploy; no output means they are the same:

```sh
diff <(curl -fsS https://www.cloudflare.com/ips-v4 | grep . | sort) \
  <(grep -oE '"[0-9.]+/[0-9]+"' relay/container.ts | tr -d '"' | sort)
```

To deploy it:

1. Check that the account is on Workers Paid.
2. In `relay/`, deploy the containers and then the relay, with the version this
   was tried with locally (the one in `.github/wrangler` is older):

   ```sh
   npx wrangler@4.177.0 deploy -c wrangler.containers.toml
   npx wrangler@4.177.0 deploy
   ```

   The relay's secrets stay as they are. There is no image to build.
3. On the site, turn Network on and run `curl -I https://registry.npmjs.org/` in
   the terminal: it answers 200. `curl -I https://pypi.org/` must still work.
   Then try `npm install` of a small package.
4. A few minutes later, check in the Cloudflare dashboard, under Containers,
   that no instance is still running.
5. Correct the bullet about the network in [KNOWN_LIMITS.md](./KNOWN_LIMITS.md).

To go back, run `npx wrangler@4.177.0 rollback` in `relay/`. Sites behind
Cloudflare are then refused again, no container starts, and nothing else
changes. Do not delete `yurt-relay-containers` while the relay names it. Its own
versions cannot be rolled back past its first one, which creates a Durable
Object class.

A container that is in use when `yurt-relay-containers` is deployed keeps its
old program until it has stopped. When what the relay and `relay/egress.cjs` say
to each other changes, or a change must take hold at once, also change the names
in `CONTAINERS` in `relay/worker.js`.

## The suspend/resume kernel

The _Python 3 (Yurt, suspend/resume)_ kernelspec runs a CPython built so the
sandbox can be sealed (`scripts/build-python-seal.sh`). In it
`public/demo/cell_server.py` runs `ipykernel` and passes cells and output over
the terminal to `src/notebook_kernel_worker.ts`, which speaks Jupyter's protocol
to the page.

A first start restores the **ready image** (`notebookSnapshot` in the pins):
this sandbox sealed before its first cell. A train makes and pins it with its
[snapshots](#snapshots): `release-snapshot.ts --kind notebook` starts the
notebook cold in a page, where the guest's `pkg` verifies `python-seal`, has
`scripts/notebook-image.ts` make the image from that same archive, and checks
that a page starts from it and runs a cell. The page starts cold, with a console
note, when it pins none, when the image was made from other pins, when the
package index no longer offers its `python-seal`, or when it does not come up.
Bump `NOTEBOOK_SETUP` (`src/snapshot_pin.ts`) when what it holds changes; a test
says when.

## Snapshots

The page restores a sealed sandbox made for its device by default, instead of
booting the slim image and installing into it: a desktop browser the one with
the Python set and Jupyter (`snapshot` in the pins), a tablet or phone the one
with python alone (`tabletSnapshot`; a phone has had no snapshot of its own
since 2026-11-17). The Notebook and JupyterLab pages restore the desktop's on a
tablet and a phone too, with a 1 GiB kernel (`notebookStart` in
`src/device.ts`). A desktop browser that chooses Go under More examples
(`?env=go`) restores the Go one instead (`goSnapshot`): the slim image with the
`go` package installed and its build cache already holding the standard library
a small program imports (`GO_WARMUP_IMPORTS` in `src/capture_outcome.ts`), and
no Python or Jupyter. Phones and tablets never get it: `?env=go` there runs the
device's own page, with a note, and the choice is shown only once the site pins
a Go snapshot. Whenever its snapshot cannot be had or is refused, the home page
boots the image as before, with a console note, and the Notebook and JupyterLab
say that they cannot start; `?snapshot=0` always boots the image. Each snapshot
records what is in that Linux, which the page shows above the terminal (it is
also `/etc/motd`). A repeat visit takes the checked parts from the browser's
cache (Cache API, keyed by each part's sha256) instead of downloading them
again. See
[Downloads, memory and boot times](../README.md#downloads-memory-and-boot-times)
for each one's size and the memory it needs.

A train captures its snapshots in CI. After it pushes the pins branch, if the
pins lack any of the five entries, the ready notebook's included (`--check-pin`
dropped it, see below), `scripts/release-playground.sh` dispatches
`release-snapshots.yml` (`publish=true`, at the branch head, with the one
automatic rerun; by default it captures these five on hosted runners, checks
each one and publishes the `snapshot-<train>` prereleases), downloads the run's
`snapshot-pins` artifact, merges its entries into `artifacts/pins.json`, checks
each with `--check-pin` and pushes the commit to the pin PR's branch, before the
merge prompt. When `--check-pin` keeps all five pins nothing is dispatched. To
replace a snapshot by hand during a release, push its new pin to the pin PR's
branch, with the README table that `deno run -A scripts/snapshot-table.ts`
writes from it (the PR's checks compare the two), and `--resume`. `--check-pin`
does not ask whether the pin's release exists: check that first, in a checkout
with the new pins, with
`YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh`, which downloads
each snapshot and prints a `WARNING` for one it cannot get. While the branch has
all five entries and `--check-pin` accepts each, the train keeps them, even when
it recorded a capture. It stops when one is refused; when one is missing it uses
the capture, which replaces all five. `--local-snapshots` keeps the manual flow
below (no dispatch; the train ends with the reminder to capture by hand). The
workflow also runs on its own with `publish=false`: it uploads the zips and
entries as workflow artifacts and `release-snapshot.ts --dry-run` only warns
("would refuse to publish") when the train's snapshot release already exists
with another sha256; with `publish=true` that stays an error.

Nobody has to run the snapshot checks for a release: `release-snapshot.ts`, in
CI and by hand, restores its own capture in headless Chromium before it
publishes or pins it, and runs the `--live` checks of
`scripts/verify-snapshots.ts` on it (what it holds, the Notebook's start, Go's
complete build cache, an up-to-date `go build` within
`GO_REBUILD_LIMIT_SECONDS`). A kind that fails is not released and has no pin
entry, its job fails, and without an entry for every kind asked for there is no
`snapshot-pins` artifact, so the train stops. The kinds that passed keep their
prereleases, and a rerun reuses them. The error in the job's log says which
check failed.

What a person still does, once the snapshots are pinned: measure each one's
`restorePeakMiB` with `scripts/measure-boot.ts` and add it to its pin. It feeds
the README's table and says nothing about whether the snapshot works, so the
release does not wait for it. `scripts/verify-snapshots.ts --files`, run by hand
on the finished pins, still exits 1 while one is missing.

By hand, a snapshot is the kernel's memory after an install in the browser, so
it is captured locally:
`deno run -A
scripts/release-snapshot.ts --kind desktop|tablet|go|playwright|rust|notebook`,
from a clean checkout at its pushed head whose `artifacts/pins.json` names the
train (with the pinned blobs installed, the sibling kernel checkout clean at the
pinned rev, and Playwright's Chromium). It serves the page, runs
`?snapshot=capture` in headless Chromium, checks that the file decodes in full
and was built from the pinned kernel and image and the Python the live index
offers, restores it and checks it as above, publishes it as the prerelease
`snapshot-<train>` (`snapshot-tablet-<train>`, `snapshot-go-<train>`,
`snapshot-playwright-<train>`, `snapshot-rust-<train>`,
`snapshot-notebook-<train>`) and writes its pin, with its kernel memory and what
it holds. Go's capture installs `go` with pkg and then builds a warm-up program
as the login user, so `~/.cache/go-build` holds the compiled standard library
when it is sealed: a user's first `go run` then compiles only their own package.
On December 14 the warm-up took 47 minutes of a 49-minute hosted capture. Go
gets 75 minutes for capture, leaving 15 minutes of the job for setup,
verification and publication. Run `scripts/measure-boot.ts` with
`--query 'start&platform=desktop&env=go'` for its `restorePeakMiB`. The check of
its restore makes a first build, which must compile nothing of the standard
library, and the same build again, which has nothing to compile and must not be
slow (`GO_REBUILD_LIMIT_SECONDS`). Rust's capture (`?env=rust`, `rustSnapshot`,
`snapshot-rust-<train>`) installs `rust` with pkg, writes `~/main.rs` as the
login user, compiles it and runs it, makes, builds and runs a Cargo project
offline, removes both builds, and writes zeros over what the install deleted.
The check of its restore repeats both builds. They make no first build faster
(the standard library ships compiled); what they add to the size is not
measured. No train captures it yet, so one that drops its pin ends with the
reminder to capture it by hand; to have the train do it, add it to the default
`kinds` of `.github/workflows/release-snapshots.yml` and to `snapshot_pin_keys`
in `scripts/release-playground.sh`. The capture of 2026-12-30, of the published
package, took about 2 minutes on a Mac and made 180.7 MB, with 784 MiB of kernel
memory. `rustc` itself takes about 1 s of a build; the rest is the link, which
starts `wasm-ld` and the post-link step without `clang-23`. The first run of
each program also costs its load: 1.3 s for `rustc`, 1.6 s for `wasm-ld`.
Playwright's capture installs `node` with pkg, then stages playwright-core (the
site's own `playwright-core.tgz`), the `yurt-chrome` module and the example in
the login home with the same code the `?env=playwright` page runs
(`src/playwright_setup.ts`), so a restored page only checks them; the check of
its restore is that node loads both. Like Go's, it is optional: a train without
it is whole, and the page then installs live. `--dry-run` stops before the
release and the pin; `--tag` names a second snapshot of one train (a published
one is never replaced). A train keeps the pin only while
`release-snapshot.ts --check-pin` accepts it, and otherwise drops it and says to
run the script again; so does a change to the page's boot setup (`BOOT_SETUP` in
`src/snapshot_pin.ts`). The deploy fetches every snapshot
(`YURT_INSTALL_SNAPSHOT=1`), and a problem with one never fails the deploy. CI's
jupyterlite and sandbox_file scenes fetch the desktop's
(`YURT_INSTALL_SNAPSHOT=snapshot`; the notebook cannot start without it), and
its memory_budget and webkit scenes the tablet's (`tabletSnapshot`); no PR scene
fetches the go, playwright, rust or notebook one.

A snapshot keeps the CPU features of the browser it was made in
(`/proc/cpuinfo`'s `flags`), and the kernel refuses it in a browser that lacks
one. Every capture therefore runs with relaxed SIMD hidden
(`scripts/lib/portable_wasm.ts`): Chromium, Deno and WebKit 27 have it, WebKit
26 and Firefox 141 do not. The check after a capture refuses a snapshot that
records a feature outside that file's list, and CI's webkit scene restores the
tablet's in Safari's engine, with relaxed SIMD hidden as in Safari 26. When a
newer Chromium adds a feature, the check names it: hide it in the capture too.
The first snapshots of playground-2026.12.29-7753e7c were made without this, and
Safari refused all six.

The page restores a pinned snapshot while the live index still offers the
releases it was sealed with. They are the snapshot's `builtFrom.pythonSet`: the
kind's own packages plus the tool packages every snapshot installs
(`TOOL_PACKAGES` in `src/snapshot_pin.ts`: zsh, make, jq, sqlite, zstd, xz); a
dependency pkg adds on its own (pip, ncurses, ca-certificates) is not part of
it. When the index cannot be read, the page restores the snapshot too. So:

- **A newer build needs no re-pin.** Visitors keep the sealed releases, and the
  next train captures the newer ones.
- **A new member of the Python set needs one.** The page then looks for a set
  that no earlier snapshot has, and restores none of them while it can read the
  index. Capture and pin the desktop's and the tablet's with the page that asks
  for it, before deploying it.
- **Re-pin at once when one of those releases is yanked, removed or listed with
  another archive.** The page then refuses the snapshot (table below).
- **A security fix does not reach these visitors by itself: re-pin, then yank.**
  Re-pin once the fix is in the newest complete set, the one a capture takes.
  For the desktop's, python, numpy, pyzmq, jupyter-kernel and python-browser
  must all be published at the same new `yurt_N`; until then a capture seals the
  old ones again, without a warning. The tablet's python goes with
  python-browser; Go's go, Playwright's node, Rust's rust and each tool package
  count alone. Then yank the old release: the Python install a desktop browser
  keeps after booting the image (`src/python_layer.ts`) goes with a yank, not
  with a new snapshot. Yanking earlier can leave no complete set to capture or
  install, and if the desktop's snapshot holds that release, the Notebook and
  JupyterLab do not start after the yank until the re-pin is deployed. A yank
  counts once yurt-packages has published the new index and its `mirror.yml` has
  copied it.

| Where                                     | After its snapshot is refused                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| Home page, desktop: Python, Go or Rust    | boots the image and installs the packages                                        |
| Home page, desktop: Playwright            | boots the image; installs only node, once the user allows the browser bridge     |
| Home page, tablet or phone; the Agent tab | a shell without Python                                                           |
| Notebook, JupyterLab                      | do not start                                                                     |
| CI, the tablet's                          | `memory_budget` and `webkit` fail on every PR that is not docs-only              |
| CI, the desktop's                         | `jupyterlite` fails (PRs leave it out); `sandbox_file` installs and may time out |

To re-pin, capture each refused kind again with a new `--tag`
(`snapshot-<train>-2`, `snapshot-tablet-<train>-2`, `snapshot-go-<train>-2`,
`snapshot-playwright-<train>-2`, `snapshot-rust-<train>-2`,
`snapshot-notebook-<train>-2`; `-3` when `-2` is taken), pin them, and deploy.
The workflow does it too, see
[After a package](#after-a-package-only-the-snapshots-that-hold-it).

`release-snapshot.ts --check-pin --kind K` asks a different question, the
train's: whether the pin is built from the current pins and holds the newest set
the index offers. It also keeps the pin when the index cannot be read. After a
publish it can refuse a pin that the page still restores. To see whether the
page restores the pins, install the snapshots
(`YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh`) and run
`deno run -A scripts/verify-snapshots.ts --live --kind K`; it reports
`not restored from its snapshot` when the page boots the image instead. Check
first that the install printed no `WARNING`: a snapshot that is not there is
reported the same way.

Never add `&platform` to a capture URL. The capture kind alone (`capture`,
`capture-tablet`, `capture-go`, `capture-playwright`, `capture-rust`) picks what
is captured, and every kind is captured on a desktop page, at desktop size, as
`release-snapshot.ts` runs it (`?start&snapshot=capture-tablet`). A phone or
tablet page (`&platform=phone|tablet`, or a real phone or tablet) is shell-only
(`noPython` in `src/page.ts`), so the capture's Python install never starts: the
page refuses such a capture and says why (#356); before that it booted to
"running" and stopped there without a word. Typical times for a by-hand
`?start&snapshot=capture-tablet` in desktop Chrome: about 67 s to a 78 MB zip,
of which about 32 s installing, 9 s precompiling and 4 s sealing; the desktop
`?start&snapshot=capture` took about 110 s for 143 MB.

To try another snapshot without a pin or a deploy, capture and upload it
locally:

```sh
deno run -A scripts/snapshot-local.ts [--packages pandas,scipy] [--name NAME]
```

It captures the way `release-snapshot.ts` does (same prerequisites, same checks;
the page checkout need not be a pushed head, which it only notes), and
`--packages` installs those packages after the Python set (or the kind's own),
before the seal. It then pushes the parts and a `manifest.json` (the pin's
fields) as one parentless commit to `refs/snapshots/<name>` in
YurtOS/yurt-playground (not a branch, so a clone does not fetch it), reads the
manifest back from raw.githubusercontent.com and prints
`https://play.yurtos.com/?snapshot=<commit sha>`. It first checks that the live
site runs this checkout's build (its `/pins.json`), since the site restores only
its own. The page takes only a 40-digit commit sha, and restores it only when a
`refs/snapshots/*` ref of the repository points at it: raw.githubusercontent.com
also serves fork and pull-request commits under the repository's path, so the
page asks the GitHub API's list of those refs first (60 unauthenticated requests
an hour per address; without an answer it boots the image). The manifest takes
every check the pin does, each part is checked against it, and anything else
boots the image as without the flag. `--file PATH` uploads an existing capture,
`--dry-run` stops before the push. `--kind` picks the snapshot as above
(`?snapshot=capture`, `capture-tablet`, `capture-go`, `capture-playwright`,
`capture-rust`); each restores only on a page of its kind, since a page refuses
a snapshot whose Python is not the one it asks the live index about (python
alone on a tablet or phone, the go package for Go), and the printed URL names
its platform (and Go's `env=go` or Rust's `env=rust`). `--before-deploy` turns
the site check into a note, for a snapshot of pins that a pending deploy brings.
List the uploads with `git ls-remote origin 'refs/snapshots/*'`; delete one with
`git push origin :refs/snapshots/<name>`, after which the page refuses its URL.
Two things the script does not check. First, a capture from page code that
changed `SEAL_VERSION`, `BOOT_SETUP` or the header format against the deployed
page: only the pins are compared, and the site then boots the image (keep the
page checkout at the pushed main). Second, `--packages` extras whose install
moves a member of the Python set: the snapshot keeps the set's label, which no
longer describes its memory.

### After a package: only the snapshots that hold it

This needs no train: the snapshots are captured on the pinned one.

1. Publish the package, and wait for yurt-packages' `mirror.yml` to copy the new
   index. A capture takes the newest set that the live index offers.
2. See which snapshots hold it (here `go`). This prints their pin keys:
   `goSnapshot` is the kind `go`, and `snapshot` is the kind `desktop`. After
   `python-set` it is always `desktop tablet notebook`: the notebook holds the
   set's `python-seal`.

   ```sh
   jq -r --arg p go 'to_entries[] | select(.key | endswith("napshot")) | select([.value.contents.packages[]?.name, (.value.builtFrom.pythonSet | split("@")[0])] | index($p)) | .key' artifacts/pins.json
   ```

3. Capture those kinds from main. `number` is the first that no release of these
   kinds has for this train (`gh release list`): a published snapshot is never
   replaced. Here it is 3, and `<train>` is `train` in `artifacts/pins.json`.

   ```sh
   gh workflow run release-snapshots.yml --ref main -f train=<train> -f kinds="go" -f number=3 -f publish=true
   ```

4. On a new branch from main, put the run's entries into the pins and write the
   README's table from them:

   ```sh
   gh run download <run id> -n snapshot-pins -D /tmp/snapshot-pins
   jq -s '.[0] + .[1]' artifacts/pins.json /tmp/snapshot-pins/snapshot-pins.json > /tmp/pins.json
   mv /tmp/pins.json artifacts/pins.json
   deno run -A scripts/snapshot-table.ts
   ```

5. Measure each new snapshot's `restorePeakMiB` (see above; the notebook's pin
   has none): its new pin lacks it. Then run `snapshot-table.ts` again: the
   table shows it.
6. Open a pull request with both files, merge it, and [deploy](#previews).
7. A package under a copyleft license also needs its sources published, in a
   `gpl-sources-packages-<date>` release in yurt-packages.
