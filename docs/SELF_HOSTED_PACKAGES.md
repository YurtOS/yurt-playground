# Serving your own packages

The page installs packages (the Packages panel, `pkg` in the terminal, the
notebooks' Python) from a package repository. play.yurtos.com uses Yurt's,
YurtOS/yurt-packages. To run the playground on your own machine, with Yurt's
packages or your copy of them, use [your own server](SELF_HOSTED_SERVER.md): one
container, nothing to build. This page is about a repository that you sign
yourself, and about a page that you build yourself, which you can point at your
own repository with one build variable and no change to the source.

Two things decide what a sandbox installs, and they live in different places:

- **Where the bytes come from:** the page. You set it when you build or serve
  the page.
- **Which bytes are trusted:** the image the sandbox boots. Its `pkg` verifies
  every index and every package against a signing identity written in the image.
  The page cannot change that identity, and does not try: a page pointed at a
  repository the image does not trust installs nothing from it.

## 1. Publish a repository

A repository is a directory of static files served over HTTPS, laid out like
YurtOS/yurt-packages (copy its `tools/` and `.github/workflows/release.yml`):

```text
index.json                       the package list, schema 1
index.json.bundle                its Sigstore signature
index-bundles/<sha256>.bundle    optional: a copy of it under index.json's sha256
packages/<name>.json             each package's releases: url, sha256, size
packages/by-hash/<sha256>.json   a copy of it under its sha256: what index.json names
artifacts/<name>/<version>/<name>-<version>-<build>.yurtpkg
artifacts/<name>/<version>/<name>-<version>-<build>.yurtpkg.bundle
```

Every `index.json` and every `.yurtpkg` is signed with Sigstore's keyless
signing, as YurtOS/yurt-packages' release workflow does:

```sh
cosign sign-blob --yes --bundle index.json.bundle index.json
mkdir -p index-bundles   # optional
cp index.json.bundle "index-bundles/$(sha256sum index.json | cut -d ' ' -f 1).bundle"
cosign sign-blob --yes --bundle "$archive.bundle" "$archive"
```

The copy in `index-bundles/` never changes, so when a CDN still serves the old
`index.json.bundle` next to a new `index.json` just after a publish, the page
and `pkg` find the right signature there.

There is no key to keep. The signature records who signed: a **subject** and an
**issuer**. Signed from a GitHub Actions workflow they are the workflow's
identity, for example
`https://github.com/<you>/<repo>/.github/workflows/release.yml@refs/heads/main`
and `https://token.actions.githubusercontent.com`. Write these two strings down:
the image trusts the repository by them. `tools/repo_signing.py check --strict`
verifies every bundle before you publish.

Your own server hands the files out itself, so this is only for a page that you
build: it fetches them from the browser, and it is served with
`Cross-Origin-Embedder-Policy: require-corp`. Serve the repository from the
page's own origin, or answer with `Access-Control-Allow-Origin` (`*`, or your
page's origin).

## 2. Trust it in your image

`pkg` reads its trusted repositories from `/etc/yurt-pkg/trusted-repos.toml` in
the image. Add an entry whose `url` is the URL the page is built with (a final
`/` may be left out; your own server goes by the `id` and not by the `url`), and
whose `signing_subject` and `signing_issuer` are your repository's:

```toml
[[repo]]
id              = "corp"
url             = "https://pkgs.example.com/yurt/"
priority        = 10
signing_subject = "https://github.com/example/yurt-repo/.github/workflows/release.yml@refs/heads/main"
signing_issuer  = "https://token.actions.githubusercontent.com"
```

Yurt's own entry (`id = "official"`) may stay or go. The Sigstore trust root,
`/etc/yurt-pkg/sigstore-trust-root/trusted_root.json`, stays as it is.

To get the file into your image, edit it in a sandbox of the playground image
and commit that sandbox as your image (`yurt commit`, as in
[Build your own service](BUILD_YOUR_OWN.md)). Write the file
(`sudo tee /etc/yurt-pkg/trusted-repos.toml`): `pkg add-repo` refuses, with
`add-repo requires repo:write capability integration`.

[Your own server](SELF_HOSTED_SERVER.md) takes that image as a file. A page that
you build yourself serves the one it was built with
(`artifacts/playground.yurtimg`).

## 3. Point the page at it

On your own server, mount the repository at `/data/packages` and set
`YURT_PACKAGES_REPO_ID` to your entry's `id`. The rest of this section is for a
page that you build yourself.

```sh
PLAYGROUND_PACKAGE_REPO_URL=https://pkgs.example.com/yurt/ \
  deno task build-static      # or: deno task serve
```

The build compiles the URL into the page's scripts and admits that directory,
and nothing else on its host, in the Content Security Policy. A URL that is not
`https` stops the build; `http` is allowed for `localhost` and `127.0.0.1`, to
test with a repository served next to the page. Credentials, a query or a
fragment in the URL stop it too.

With `PLAYGROUND_PACKAGE_REPO_URL` unset the page uses YurtOS/yurt-packages, as
before: the same configuration and the same Content Security Policy.

## What happens on an install

The page finds the image's `trusted-repos.toml` entry for the configured URL (on
your own server: the entry with the configured `id`), fetches the files it needs
from the repository, and hands them to the guest's `pkg` with that entry's
identity. `pkg` verifies the index and every archive before it installs
anything. In the terminal, the page points that entry at its relay on the
sandbox's loopback, which fetches the files for `pkg`; the identity stays the
image's.

If the image has no such entry, installs stop with
`/etc/yurt-pkg/trusted-repos.toml does not trust <url>` (on your own server:
`the image has no repository "<id>"`), and the terminal's `pkg` has no
repository to reach. The page never falls back to Yurt's identity for your
repository's files, or to Yurt's repository.

## Limits today

- **The notebooks need Python from your repository.** The Python notebook
  installs the Python set (`python`, `numpy`, `pyzmq`, `jupyter-kernel` and
  `python-browser`), and the Suspend/Resume notebook's kernel needs that set
  with its `python-seal`, all of one `yurt_N` build, from the configured
  repository. The Python notebook installs `zsh`, `make`, `jq`, `sqlite`, `zstd`
  and `xz` with the set. Publish all of these and the packages they depend on
  (from YurtOS/yurt-packages, re-signed by you) or those notebooks do not start.
  Resuming a suspended notebook needs only the `python` and `python-seal` it was
  suspended with.
- **Snapshots still come from Yurt.** The prebuilt snapshots the page offers are
  YurtOS/yurt-playground releases, not packages.
- **One repository.** The page fetches from one repository. Your image may trust
  more, but only the one the page is built with is reachable from the tab.
- **The page's own text still names YurtOS/yurt-packages** where it describes
  packages. Edit `public/index.html` if that matters to your users.

## Building your own packages

Not supported from public sources yet. A package is built from a port, and the
ports, the package manifest (`yurt-pack.toml`) and the tool that turns a build
into a `.yurtpkg` are not public. What you can do today is the rest of this
page: mirror the packages of YurtOS/yurt-packages, sign them and their index
with your own identity, trust that identity in your image's
`trusted-repos.toml`, and point the page at your repository.
