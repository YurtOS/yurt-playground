# Yurt playground

A Linux sandbox that runs entirely in your browser tab: a shell, Python and
Jupyter, with nothing running on a server. It runs on Yurt, an original
Linux-compatible kernel written in Rust and compiled to WebAssembly. Yurt is not
Linux itself: it implements the Linux system-call interface, so ordinary Linux
programs (BusyBox, CPython, git), compiled to WebAssembly for it from their
usual sources, run as they would on Linux. The same sandbox also runs natively
on your machine as a desktop app.

What a sandbox in a tab is for: coding environments that need no server per
user, a place to run the tools an AI agent calls, away from your machine,
notebooks that keep working offline, and sandboxes embedded in a product of your
own.

## Try it

**<https://play.yurtos.com>**: press _Start_.

- **Boot.** The page restores a ready-made snapshot of a booted sandbox: a shell
  prompt in about 2 s and Jupyter ready in about 4.5 s on a desktop (measured in
  Chromium; WebKit, Safari's engine, takes about 7 s to Jupyter; see
  [Benchmarks](docs/BENCHMARKS.md)).
- **First visit.** A desktop browser downloads a 74.4 MB snapshot with Python
  and Jupyter once, plus the kernel (3.3 MB compressed). A tablet or phone
  downloads a 57.8 MB snapshot with Python on the home page, plus the kernel. A
  repeat visit takes them from the browser's cache.
- **Memory.** A desktop browser's sandbox has almost 2 GiB for its files and the
  kernel, 1 GiB in Safari and in the Suspend notebook. Every file is in the
  tab's memory: installed packages count.
- **Phones and tablets boot too**: both get the shell and Python. The Notebook
  and JupyterLab run there too, each restoring the desktop's snapshot in a
  sandbox of its own. The kernel gets 1 GiB; `?memory=512m` gives a phone's home
  page a smaller one, which leaves room for more programs.
- **Save and continue.** _Save_ keeps the machine in this browser, running
  programs and Python variables included, without stopping it. The next visit
  offers _Continue_ beside _New machine_, and every terminal goes on where it
  was. A program that has loaded compiled packages (pandas or matplotlib from
  pip) cannot be saved while it runs: Save says so and changes nothing.
- **Go, on a desktop.** Under _More examples_, or open `?env=go`: the sandbox
  comes with `go` and its standard library already compiled, so the first
  `go run` of a small program (one that imports `fmt`, `bufio`, `os`, `strings`)
  takes about 4 s instead of about 10 minutes, and a repeated one about 2 s
  (measured in headless Chromium). It holds no Python or Jupyter, downloads a
  104.2 MB snapshot once, and is never offered on a phone or tablet.
- **Rust, on a desktop.** `?env=rust`: `rustc`, `cargo` and the linker, with a
  `~/main.rs` to start from. The first `rustc main.rs && ./main` takes about 8
  s, a repeated one 4 s, and `cargo new` with its first build 6 s (headless
  Chromium on a Mac, medians of three). In Safari 27.2 every build takes about
  40 s; in 26.0 `rustc` crashes the tab. The download is 190.6 MB, and the tab
  needs about 3 GB of memory while it links, 3.6 GB in `cargo build` (its
  footprint in Activity Monitor). No Python or Jupyter, and never on a phone or
  tablet.
- **Plots.** `pip install matplotlib` works with _Network_ on. The
  suspend/resume notebook has NumPy and matplotlib ready, and your variables and
  plots are still there after Suspend and Resume.

_Open the full Notebook_, and JupyterLab under _More examples_, open the full
Jupyter interfaces. What changed in each release is in
[the release notes](https://yurtos.github.io/yurt-playground/); where it is
going, in [the roadmap](docs/ROADMAP.md).

## What works today

|                                   | Browser                                                                        | Desktop app                                        |
| --------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------- |
| Shell (BusyBox `ash`), `curl`     | ✓                                                                              | ✓                                                  |
| git                               | as a package                                                                   | as a package: `sudo pkg install git`               |
| Python 3.14                       | ✓                                                                              | ✓                                                  |
| NumPy                             | ✓ (`pip install numpy` in a phone's or tablet's terminal)                      | ✓                                                  |
| pandas, matplotlib                | `pip install`, with _Network_ on; pandas on a computer only                    | `pip install`                                      |
| Jupyter Notebook and JupyterLab   | ✓                                                                              | ✓                                                  |
| Node.js 22                        | as a package                                                                   | ✓ in the image                                     |
| Gemini CLI                        | as a package (it needs the desktop app's network for its API)                  | as a package: `sudo pkg install gemini-cli`        |
| Go, Rust, `gh`, clang (C and C++) | as packages; not clang and Rust on an iPhone or iPad                           | as packages                                        |
| Runs in                           | the tab (WebAssembly, no server)                                               | the native Yurt runtime on your machine            |
| Boots                             | the slim image, or a snapshot of it with Python installed                      | the full image                                     |
| Network from inside the sandbox   | off until _Network_ is on, then via the relay; `pkg` always works              | yes (Python verifies TLS; BusyBox `wget` does not) |
| Works offline                     | yes, after the sandbox is up                                                   | yes                                                |
| Needs                             | Chrome, Edge or Firefox 150+ (desktop, Android), or Safari (Mac, iPhone, iPad) | macOS (Apple Silicon) or Debian/Ubuntu             |

In the browser, files live in the tab's memory: a reload starts a fresh sandbox
(_Download home_ saves your home directory first). Planned, not done yet: files
that survive a reload. The [roadmap](docs/ROADMAP.md) has the rest, and
[Known limits](docs/KNOWN_LIMITS.md) lists what does not work yet in one place,
and [Benchmarks](docs/BENCHMARKS.md) has the dated numbers.

### What is in the sandbox

The browser boots the **slim image** (its release file is 7.2 MB): BusyBox
1.37.0 (151 applets, `ash` among them), `curl`, `openssl`, CA certificates, the
`pkg` package client and a passwordless `sudo` for the default user. `zsh`,
`make`, `jq`, `sqlite3`, `zstd` and `xz` are packages: every snapshot installs
them with its other packages, and a fresh boot installs them with the Python
set. By default it restores a snapshot of that image instead of booting it: on a
desktop with the Python set installed (or, when Go is chosen, with `go` and a
warm build cache instead), on a tablet or phone with Python alone.

The desktop app and `yurt run playground` boot the **full image** (a 56 MB
download): the slim image plus the Python set, Node.js, Datasette and `bash`,
`zsh`, `make`, `jq`, `sqlite3`, `zstd` and `xz`. Gemini CLI is a package in
both: `sudo pkg install gemini-cli`.

The Python set is CPython 3.14.7 with pip 26.1, NumPy 2.5.0, and the Jupyter
kernel (`ipykernel` 7.2.0, IPython 9.13.0, pyzmq 26.4.0).

## Help bring Yurt to customers

We're looking for a business partner to help identify customer opportunities,
build relationships, and bring Yurt to market.

Contact Ofer at [ofersa@gmail.com](mailto:ofersa@gmail.com), or
[Sunny](https://github.com/smarcd) on GitHub.

## The agent's model

The home page's agent runs a model in the tab, on WebGPU: Gemma 4, whose weights
download once from Hugging Face and then stay in the browser. With that model,
nothing you type leaves your computer. A browser without WebGPU is told so. The
agent can also run a model on OpenRouter, with your own OpenRouter account (the
only choice on a tablet or phone); then your task and what the agent reads in
the sandbox go to OpenRouter (see [Privacy](#privacy)).

## Privacy

The sandbox runs in the tab, and what you do in it stays in this browser unless
you choose otherwise. What does leave it, and where it goes:

- **Cloudflare** hosts the site. The production site
  (`yurt-playground.pages.dev`) counts page views with Cloudflare Web Analytics,
  which sets no cookies (`src/web_analytics.ts`); previews, local serving and
  the desktop app do not. When you turn the sandbox's network on, Cloudflare
  Turnstile (`challenges.cloudflare.com`) checks the browser before the relay
  gives it a token. The packages you install come from Cloudflare too
  (`packages.yurtos.com`), where
  [YurtOS/yurt-packages](https://github.com/YurtOS/yurt-packages) is published.
- **Yurt's relay** (`yurt-relay.ofersa.workers.dev`, `relay/`), only when you
  turn the sandbox's network on: the sandbox's TCP connections and name lookups
  go out through it. It sees which names are looked up, which addresses are
  reached and how much data passes, not the contents of encrypted connections
  (TLS is end to end, for programs that check certificates; BusyBox `wget` does
  not). It could read and change connections that are not encrypted, such as
  plain HTTP.
- **GitHub**, only when you open a shared snapshot link (`?snapshot=<id>`): the
  page asks `api.github.com` which snapshots this repository published, then
  downloads that snapshot from `raw.githubusercontent.com`.
- **Hugging Face** serves the in-tab model's weights, downloaded when you start
  the agent with that model. The model runs in the tab.
- **OpenRouter**, only when you choose an OpenRouter model for the agent: your
  task and what the agent sees in the sandbox (the output of its commands, the
  files it reads) go to OpenRouter under your account. Your OpenRouter key is
  kept in this browser's storage and sent only to `openrouter.ai`.
- **The sites a Playwright program opens**, only when you choose Playwright and
  allow it in the Yurt browser bridge extension's window: the program drives
  tabs in your browser, which load what it asks for, with your browser's
  sign-ins ([Playwright in the sandbox](#playwright-in-the-sandbox)).

Nothing else leaves the browser, and the page's Content Security Policy
(`src/csp.ts`) lets it connect only to its own site and the addresses above. The
desktop app is different: its sandbox runs natively on your machine and has the
network. The sandbox's files live in the tab's memory. What the page keeps
between visits stays in this browser's storage (Cache Storage, IndexedDB, the
origin private file system and localStorage). It includes downloaded packages,
model weights and snapshot parts; the sealed sandboxes of the agent (with its
chat), the suspend/resume notebook and the snapshot demo; and your OpenRouter
key. Clearing the site's data in the browser removes all of it.

## Driving the sandbox from a program

The page exposes `window.yurt` for a driver -- an agent, a test -- on the hosted
site and in the desktop app alike: `await yurt.ready`, then
`yurt.exec(cmd, { stdin, timeoutMs, maxOutputBytes, cwd, env })` for a result
with `stdout`, `stderr`, `code` or `signal`, `timedOut` and the truncation
flags; `yurt.spawn` for a handle with `wait()` and `kill(signal)`;
`yurt.fs.read/write/list/download`; `yurt.status` and `<html data-yurt-status>`
for "idle", "booting", "running" or "failed". Every command is a process of the
page's own, not a keystroke in the terminal.

`code` and `signal` are the process's wait status, as `waitpid(2)` gives it,
whoever sent the signal: a normal exit is `code` (the exit status) with
`signal: null`; a signal death is `signal` (`"SIGTERM"`, `"SIGKILL"`, ...) with
`code: null`, and `coreDumped` says whether it dumped core. A signal death is
never reported as `code` 128+n -- that is only a shell's convention -- so
`kill -TERM $$` gives `signal: "SIGTERM"`, while a process that catches the
page's SIGINT and exits 130 gives `code: 130`. In the desktop app the host
reports a single number, so there a signal is inferred from the kill the page
sent.

The desktop app also serves the same thing over HTTP for a program on the
machine, on the launcher's loopback port under `/api/`. The token is printed
once (`API token: …`) and left in `~/.yurt/playground.json` (mode 0600) while
the launcher runs (with no `url` in it until the sandbox is up). One launcher
runs per user: a second launch says so, with the page's URL, opens it, and
exits. Every request carries the token as `Authorization: Bearer <token>`:

```sh
T=$(jq -r .apiToken ~/.yurt/playground.json); U=$(jq -r .url ~/.yurt/playground.json)
curl -H "Authorization: Bearer $T" ${U}api/status
ID=$(curl -s -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"cmd":"python3 -c \"print(6*7)\"","timeoutMs":60000}' ${U}api/executions | jq -r .id)
curl -H "Authorization: Bearer $T" "${U}api/executions/$ID?wait=1"
curl -H "Authorization: Bearer $T" -X PUT --data-binary @data.csv "${U}api/fs/content?path=/home/user/data.csv"
```

| Route                                                                                         | Does                                                                                              |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /api/status`                                                                             | `{native, status, bootMs, executions: {active, limit}}`                                           |
| `POST /api/executions` `{cmd, stdin?, stdinBase64?, timeoutMs?, maxOutputBytes?, cwd?, env?}` | `201 {id}`; `429` past 16 active                                                                  |
| `GET /api/executions`                                                                         | every execution still held                                                                        |
| `GET /api/executions/{id}`                                                                    | its state; with `?wait=1` the result, read once                                                   |
| `DELETE /api/executions/{id}` `{signal?}`                                                     | signal it (SIGKILL by default)                                                                    |
| `GET` / `PUT /api/fs/content?path=`                                                           | a file's bytes, `application/octet-stream`; `PUT` takes `X-Yurt-Mode: 644` and `X-Yurt-Atomic: 0` |
| `GET /api/fs/entries?path=`                                                                   | `[{name, type, size, mode}]`                                                                      |

Results are JSON, so a command's output is text there; binary output goes
through a file. A process running as you on this machine is you: that is the
whole of the access model. Errors are `{error, code}`; an `Origin` other than
the launcher's own is refused, as is any `Host` but `127.0.0.1` or `localhost`
on the launcher's port (DNS rebinding; a forwarded port or a proxy name gets a
403), so no web page can reach it. The page's `/desktop.json` and its terminal
and kernel sockets need the token too, else a 401; the page's files are the
public site's and need nothing. The URL the launcher prints and opens carries a
one-time code in its fragment (`#code=`, which a browser never sends to a
server), not the token: the page drops it from the address bar, trades it once
for the token, and keeps that in the tab's `sessionStorage` (a reload keeps
working; a new tab opened by hand does not, and says to open the app from its
launcher). A code is dead after its first use or two minutes, whichever comes
first; each launch gives a fresh one. The page's `window.yurt` and a `curl`
share one registry: at most 16 running or stuck executions per sandbox, results
kept ten minutes or until read.

## Playwright in the sandbox

On a desktop Chromium browser, a Playwright script inside the sandbox drives the
browser the page runs in: it opens tabs, reads them and takes screenshots. It
needs the **Yurt browser bridge** extension.

1. Download
   [yurt-browser-bridge.zip](https://play.yurtos.com/yurt-browser-bridge.zip)
   (also linked under _More examples_) and unzip it. On macOS, unzip it
   somewhere the folder picker shows, such as `~/Downloads` (the picker hides
   `/private/tmp`).
2. Open `chrome://extensions` (any Chromium browser: Chrome, Edge, Brave), turn
   on **Developer mode**, click **Load unpacked** and pick the folder.
3. Choose **Playwright** under **More examples** (or open
   `?platform=desktop&env=playwright`) and **Start**. The extension opens its
   own window asking whether this page's sandbox may drive the browser: click
   **Allow** (its buttons wake after a second).
4. When the page says Playwright is ready, run in the terminal:

   ```
   node playwright-example.js https://example.com
   ```

   It opens a tab, prints its title and saves a screenshot in the sandbox's
   home. A script of your own starts with
   `const browser = await require("yurt-chrome").connect();` and opens its tabs
   in the browser's own profile, as the example does:
   `const page = await browser.contexts()[0].newPage();`. `browser.newPage()`
   fails with an error ending in "the Yurt bridge drives tabs in this browser's
   own profile only (no new contexts)".
5. To try it against a local server (`deno task serve`, port 4173), load a copy
   of the extension whose `manifest.json` also lists `"http://127.0.0.1:4173/"`
   and `"http://127.0.0.1:4173/?*"` in `externally_connectable.matches`.
6. Remove it from `chrome://extensions` when you are done.

The site restores a sandbox with node and playwright-core already in it when its
pins name the Playwright snapshot; otherwise the page installs them (about 10
s).

What you allow is that page and its sandbox: anything running in the page, or in
the sandbox, can then drive the browser the way the script does, with this
browser's sign-ins, until the page closes or reloads. Allow it only if you chose
Playwright on that page yourself. The extension (`extension/` in this
repository) answers only the playground's own page, uses Chrome's debugger API
on the tabs it opens itself, and sends them to web pages only (never
`chrome://`, `file:` or an extension's pages). The agent is off in that sandbox.
Inside the sandbox, Playwright reaches the extension at `127.0.0.1:9222`, a
DevTools endpoint only a page set up for Playwright serves
(`src/cdp_bridge.ts`).

## Desktop app

The same playground, with the sandbox running natively on your machine instead
of in the tab: it boots in seconds, and the guest has real network access.

**macOS** (Apple Silicon).
[Download the disk image](https://github.com/YurtOS/yurt-playground/releases/latest/download/Yurt-Playground-aarch64-apple-darwin.dmg),
open it and drag _Yurt Playground_ to Applications. The app is not notarized
yet, so macOS blocks the first open: allow it under _System Settings → Privacy &
Security → Open Anyway_ (or run
`xattr -dr com.apple.quarantine "/Applications/Yurt Playground.app"`), then open
it again. A terminal window shows the server; close it to stop.

**Debian / Ubuntu.** Download the package for
[x86_64](https://github.com/YurtOS/yurt-playground/releases/latest/download/Yurt-Playground-x86_64-unknown-linux-gnu.deb)
or
[arm64](https://github.com/YurtOS/yurt-playground/releases/latest/download/Yurt-Playground-aarch64-unknown-linux-gnu.deb),
then `sudo apt install ./Yurt-Playground-<arch>-unknown-linux-gnu.deb` and run
`yurt-playground` (or the _Yurt Playground_ desktop entry). Ctrl-C stops it.

Either way the launcher prints
`Yurt playground: http://127.0.0.1:<port>/#code=<code>` and opens it in your
default browser. The code opens the page once, within two minutes; for another
tab or browser, run `yurt-playground` again, which opens the running app with a
fresh code. `yurt-playground --port N` fixes the port and `--no-open` skips the
browser (a headless box, a script); `--help` lists them.

Inside the app: the launcher (this repository, compiled with Deno), the site as
deployed, and the native sandbox (the Yurt desktop host and runtime, the kernel
and the full image) as pinned in `artifacts/pins.json`. The launcher starts the
host, which boots the image with a network interface, your resolvers and a few
mapped ports, and relays the terminal and the Jupyter kernel to the page over
WebSockets on the launcher's own origin.

## Run it on your machine: the `yurt` command line

The home page also offers the `yurt` command line for macOS and Linux, which
runs the same image from a shell the way you would use `docker`.

**Homebrew**, on macOS with Apple Silicon:

```sh
brew install yurtos/tap/yurt
```

**apt**, on Debian and Ubuntu (x86_64 or arm64, Linux 6.2 or newer); the first
lines, up to `sudo tee`, add the signing key and the package source, once:

```sh
U=https://github.com/YurtOS/yurt-playground/releases/latest/download
K=/usr/share/keyrings/yurt-archive-keyring.asc
sudo curl -fsSLo $K $U/yurt-archive-keyring.asc
echo "deb [signed-by=$K] $U/ ./" |
  sudo tee /etc/apt/sources.list.d/yurt.list
sudo apt update && sudo apt install yurt
```

**npx**, with Node.js 18 or newer, on macOS with Apple Silicon or on Linux (x64
or arm64, with glibc, kernel 6.2 or newer and `curl`):

```sh
npx @yurtos/cli
```

It downloads the command line and a small image, and opens a shell in a sandbox.
`npm install -g @yurtos/cli` installs the `yurt` command.

**Docker**: the [`yurtos/yurt`](https://hub.docker.com/r/yurtos/yurt) image is
the daemon and the command line in a container that needs no privileges:

```sh
docker run -d --name yurt yurtos/yurt
docker exec -u yurt yurt yurt pull playground
docker exec -u yurt yurt yurt run playground uname -sm
```

The files themselves are in the
[latest release](https://github.com/YurtOS/yurt-playground/releases/latest).

The verbs are docker's (`run`, `exec`, `ps`, `logs`, `cp`, `stop`, `kill`,
`restart`, `commit`, `inspect`, `stats`, `images`, `pull`), plus `checkpoint`
and `restore`: a checkpoint holds a running sandbox, memory and processes
included, and every restore starts another copy that carries on from there. With
`web`, the sandbox from the home page's example
(`yurt run -d --name web -p 8080:8000 playground python3 -m http.server 8000`),
running:

```sh
yurt checkpoint web web.ckpt               # memory and processes; web keeps running
yurt restore --name web2 -p 8081:8000 web.ckpt   # a copy that carries on from there
yurt stop web web2
```

[Build your own service](docs/BUILD_YOUR_OWN.md) takes a Python, a Go and a Rust
web service through it step by step: build, run, checkpoint, restore, with
measured times. Programs in Rust, C and C++ are built with the
[`yurtos/yurt-sdk`](https://hub.docker.com/r/yurtos/yurt-sdk) image on Docker
Hub; the guide shows how to package and run one.

## How the browser version works

A static page loads the kernel (`kernel.wasm`) and a snapshot or the slim image,
boots the kernel in web workers, spawns `ash` on a host-side PTY that xterm.js
talks to, and launches `ipykernel` inside the sandbox. The Jupyter Notebook and
JupyterLab interfaces are JupyterLite's frontend with one kernel plugin that
relays every message to that real `ipykernel`: none of JupyterLite's own kernels
ship, and no Python runs in the browser itself. The page needs cross-origin
isolation (COOP/COEP headers) for the shared memory the workers use, which is
why it is hosted on Cloudflare Pages.

The "Is this really running in your browser?" section on the home page has
checks you can do yourself, including re-hashing files the page downloaded
against the published pins.

A second kernelspec, _Python 3 (Yurt, suspend/resume)_, runs `ipykernel` on a
CPython built so the sandbox can be sealed, with NumPy and matplotlib linked in:
its notebook has Suspend and Resume buttons, and a cell that is printing when
you suspend carries on at the same line when you resume, from the image in the
browser's IndexedDB. Suspend saves the notebook with its outputs too. Like any
Jupyter kernel it is inside an event loop: in a cell, `await` a coroutine rather
than calling `asyncio.run()`.

## Installing more

Packages are signed and published in
[YurtOS/yurt-packages](https://github.com/YurtOS/yurt-packages); its signed
[`index.json`](https://github.com/YurtOS/yurt-packages/blob/main/index.json) is
the list. To serve packages of your own, see
[Serving your own packages](docs/SELF_HOSTED_PACKAGES.md). To run the whole
playground from your own machine, for yourself or for others, see
[Running your own server](docs/SELF_HOSTED_SERVER.md).

- **Desktop app and `yurt run`:** the sandbox has a network, so
  `sudo pkg update`, then `sudo pkg install NAME`, in the terminal. Every `pkg`
  command needs root (it writes its cache and state under system directories),
  which is what the passwordless `sudo` is for. `pip install` works there too,
  for pure-Python packages and for those with a wheel built for Yurt (NumPy,
  pandas, matplotlib and [others](docs/KNOWN_LIMITS.md#everywhere)). A package
  with a C extension and no wheel is built from source, which needs a compiler
  and Python's headers: `sudo pkg update` and
  `sudo pkg install clang python-dev` first (10 s together), then
  `pip install NAME`. Without them the build stops at
  `No such file or directory: 'clang'`.
- **Browser:** the sandbox has no network until you press _Network_ (or _Install
  pandas_, which turns it on), so the page fetches packages for it.
  `sudo pkg update`, then `sudo pkg install NAME`, works in the terminal as on
  the desktop: the page answers `pkg` on the sandbox's loopback and downloads
  only files of the package repository. Or press _Packages_ in the terminal's
  bar, then _Install_ next to a package. Either way the sandbox's own `pkg`
  checks every signature, sha256 and size before it installs, and the terminal
  and the panel share one cache. With _Network_ off, `pip install` and `wget`
  fail: programs in the sandbox then have no network of their own.
  - Installed packages live in the tab's memory, like every file there, and a
    reload loses them
    ([#81](https://github.com/YurtOS/yurt-playground/issues/81)), except the
    Python set: it comes back with the snapshot, or, when the page boots the
    slim image, from the layer the browser kept of its first install.
  - A tablet or phone has much less memory for one tab
    ([#200](https://github.com/YurtOS/yurt-playground/issues/200)), so a large
    program can close it there. clang, and what needs it (Rust, `python-dev`),
    is refused on an iPhone or iPad. On every device, an install from _Packages_
    whose downloads add up to more than 256 MiB is refused.

## Downloads, memory and boot times

<!-- snapshot-table:start (scripts/snapshot-table.ts) -->
<!-- deno-fmt-ignore-start -->

Train `playground-2027.01.02-1938215.2`. Generated from artifacts/pins.json; `deno run -A scripts/snapshot-table.ts` rewrites it.

The desktop's holds the Python set and starts the Notebook, the tablet's, which a phone's home page restores too (the Notebook and JupyterLab there restore the desktop's), the interpreter alone; Go's, which a desktop browser restores when Go is chosen, holds the go package and its standard library already compiled, and no Python. A snapshot is sealed with no process in it, so nothing runs or is imported until a restore starts the shell (and, on a desktop, Jupyter). `deno run -A scripts/verify-snapshots.ts [--files] [--live]` checks each against its kind.

| Kind | Restored by | Release | Download | Kernel memory | RAM to restore (peak) | This Linux |
| --- | --- | --- | --- | --- | --- | --- |
| desktop | desktop browser (Mac, PC): `?platform=desktop`; the Notebook and JupyterLab on a tablet (iPad) and on a phone | `snapshot-playground-2027.01.02-1938215.2` | 74.4 MB in 4 parts | 434.3 MiB | 2058 MiB | BusyBox shell, Python 3.14.7, numpy 2.5.0, pyzmq 26.4.0, Jupyter kernel 0.0.1, 11 more packages (pkg list); also curl |
| tablet | home page on a tablet (iPad) and phone (iPhone): `?platform=tablet`, `?platform=phone` | `snapshot-tablet-playground-2027.01.02-1938215.2` | 57.8 MB in 3 parts | 271.8 MiB | 1148 MiB | BusyBox shell, Python 3.14.7, 11 more packages (pkg list); also curl; no Jupyter |
| go | desktop browser that chose Go: `?platform=desktop&env=go` | `snapshot-go-playground-2027.01.02-1938215.2` | 104.2 MB in 5 parts | 471.1 MiB | 1533 MiB | BusyBox shell, Go 1.28.0-rc1, 9 more packages (pkg list); also curl; no Python, no Jupyter |
| playwright | desktop browser that chose Playwright: `?platform=desktop&env=playwright` | `snapshot-playwright-playground-2027.01.02-1938215.2` | 48.3 MB in 3 parts | 205.5 MiB | 958 MiB | BusyBox shell, Node 22.23.3, 9 more packages (pkg list); also curl; no Python, no Jupyter |
| rust | desktop browser that chose Rust: `?platform=desktop&env=rust` | `snapshot-rust-playground-2027.01.02-1938215.2` | 190.6 MB in 10 parts | 817.3 MiB | 2413 MiB | BusyBox shell, Rust 1.100.1, 13 more packages (pkg list); also curl; no Python, no Jupyter |

<!-- deno-fmt-ignore-end -->
<!-- snapshot-table:end -->

The page picks its platform from the device; `?platform=phone`, `tablet` or
`desktop` overrides it as far as the device can run it, `?memory=512m` gives a
phone's home page a smaller kernel than the usual 1 GiB, which leaves room for
more programs, `?env=go` restores Go's snapshot on a desktop browser, and
`?env=rust` Rust's (each is ignored, with a note, anywhere else), and
`?snapshot=0` boots the slim image instead of restoring a snapshot. Each
download comes with the kernel (14.0 MB as a file).

The RAM figures above are the higher of two peak renderer RSS measurements
during a cold and a warm restore, including the page and its workers. Sampling
continued through the shell probe and, for desktop Python, until Jupyter was
ready. We ran `scripts/measure-boot.ts` with headless Chromium on an Apple
Silicon Mac on 2027-01-02.

The timing table below uses earlier local runs of the same tool. Downloads were
local. The phone rows are from 2026-11-17, when phones started restoring the
tablet snapshot. The other rows are from 2026-10-29. An iPad Pro 11 tested
alongside the phones took 3.55 s / 3.47 s in Chromium and 2.99 s / 2.80 s in
WebKit, close to the phone timings and slower than the October tablet rows.

| Platform                                        | Engine   | Time to a prompt, cold / warm | Jupyter ready |
| ----------------------------------------------- | -------- | ----------------------------- | ------------- |
| phone (iPhone 13)                               | Chromium | 3.59 s / 2.96 s               | none          |
| phone (iPhone 13)                               | WebKit   | 3.13 s / 2.82 s               | none          |
| tablet (iPad Pro 11, iPadOS landscape and mini) | Chromium | 1.48-1.52 s / 1.06-1.07 s     | none          |
| tablet (same three)                             | WebKit   | 1.11-1.15 s / 0.83-0.89 s     | none          |
| desktop                                         | Chromium | 1.88 s / 1.48 s               | 5.2 s / 4.4 s |
| desktop                                         | WebKit   | 1.78 s / 1.43 s               | 8.2 s / 7.9 s |

Booting the slim image instead (`?snapshot=0`, Chromium) gives a prompt at about
1.4 s on every platform; a desktop then installs the Python set and starts
Jupyter, ready at about 88 s.

Maintainers: releasing, previews and snapshot tooling are in
[docs/MAINTAINING.md](docs/MAINTAINING.md).

## License

Yurt's own code (this repository, the kernel, runtime and tooling) is licensed
under Apache-2.0; see [LICENSE](LICENSE). Most of those repositories are not
public, and this site and the releases ship them as binaries. The guest SDK and
its runtime libraries, which are linked into programs built for Yurt, are
MIT-licensed. Third-party software in the images keeps its own license; the
[third-party licenses and source](https://github.com/YurtOS/yurt-playground/releases?q=gpl-sources-playground&expanded=true)
releases, one per train, list each component and carry the source of the GPL,
LGPL and MPL ones.
