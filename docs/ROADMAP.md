# Yurt playground roadmap

The [Yurt playground](https://play.yurtos.com) is a Linux sandbox that runs
inside a browser tab. Yurt, an original Linux-compatible kernel compiled to
WebAssembly, runs BusyBox, CPython, NumPy, Jupyter, Node.js and Gemini CLI, with
nothing running on a server. The desktop app runs the same sandbox natively,
with network access.

This page says where the playground is going. It is a plan, not a promise: items
move between sections, and some will change shape or be dropped. What has
actually shipped is in the
[release notes](https://yurtos.github.io/yurt-playground/), and what is in
progress right now is in their
[Upcoming](https://yurtos.github.io/yurt-playground/#upcoming) section.

_Last updated 2026-12-10, after train
[playground-2026.12.10-e7aee5a](https://yurtos.github.io/yurt-playground/#playground-2026.12.10-e7aee5a)._

## Now

What you can use today.

- **A Linux shell in the tab.** BusyBox `ash` and 151 applets, and `zsh`, with
  no server and no network; the page keeps working offline
  ([first train](https://yurtos.github.io/yurt-playground/#playground-2026.09.21-7eb03a7)).
- **Python and Jupyter.** CPython 3.14, pip and NumPy, and Jupyter Notebook and
  JupyterLab on a real `ipykernel` running inside the sandbox.
- **A ready sandbox in seconds, on every device.** Since 2026-10-29 the page
  restores a snapshot of a booted sandbox made for its device instead of booting
  and installing: a desktop browser gets the shell, Python and Jupyter (a prompt
  in about 4 s, Jupyter in about 7 s once the 70.3 MB snapshot is downloaded;
  see [Benchmarks](BENCHMARKS.md)), a tablet or phone the shell and Python. The
  first visit downloads the snapshot once; later visits take it from the
  browser's cache. `?snapshot=0` boots the slim image instead.
- **Rust in a desktop browser.** `?env=rust` opens a sandbox with `rustc`, Cargo
  and a small project already built; `rust` is a package too.
- **pandas and matplotlib.** `pip install` gets wheels built for Yurt from
  Yurt's own package site, in the browser with _Network_ on, on phones too. The
  suspend/resume notebook has matplotlib ready.
- **Firefox.** Version 150 and newer, on a computer and on Android.
- **Phones and tablets boot.** Both get the tablet's snapshot, sized for their
  memory (the shell and Python), and a key bar under the terminal adds Esc, Tab,
  a sticky Ctrl, history and cursor keys and Paste, which the on-screen keyboard
  lacks.
- **A slim browser image that installs Python itself.** The slim image holds the
  shell, `curl`, `sudo` and `pkg` (its release file is 7.2 MB), and every page
  that runs Python installs the newest Python set from the signed package
  repository with the sandbox's own `pkg`, the first time it needs it
  ([2026.10.27](https://yurtos.github.io/yurt-playground/#playground-2026.10.27-3d32068)).
- **Instant Python on later visits without a snapshot.** When the page boots the
  slim image (`?snapshot=0`), the browser keeps the first install's files as one
  layer, so a reload has Python ready in about 11 seconds instead of about 85
  ([2026.10.27.2](https://yurtos.github.io/yurt-playground/#playground-2026.10.27-3d32068.2)).
- **A stalled install offers Try again.** When the install stops making
  progress, the cell says so, and Try again starts a fresh sandbox without
  reloading the page
  ([2026.10.27.2](https://yurtos.github.io/yurt-playground/#playground-2026.10.27-3d32068.2)).
- **Packages, released on their own schedule.** Python, Node, Gemini CLI, Go,
  `gh`, clang, OpenSSL, Perl, an x86-64 emulator (`yurtos-x86`) and more are
  published in [YurtOS/yurt-packages](https://github.com/YurtOS/yurt-packages)
  independently of trains
  ([Packages](https://yurtos.github.io/yurt-playground/#packages)). In the
  browser tab `sudo pkg install NAME` works in the terminal, since the page
  fetches the package repository's files for `pkg`, and the _Packages_ panel
  installs them too; the sandbox's own `pkg` checks every signature first. A new
  Python set reaches, with no train, the pages that install it; a restored
  snapshot or a kept install stays in use while the repository still offers its
  releases
  ([2026.10.26](https://yurtos.github.io/yurt-playground/#playground-2026.10.26-3d32068),
  [2026.10.27](https://yurtos.github.io/yurt-playground/#playground-2026.10.27-3d32068)).
- **Go, `gh` and clang in a desktop browser (`gh` on a tablet too).** The `go`
  toolchain builds and runs programs in the tab (the first `go build` compiles
  the standard library, which takes about 17 minutes there), `gh` reaches GitHub
  through the relay once _Network_ is on (installed with `pkg` on an iPad too,
  where packages over 16 MiB are refused), and `clang` compiles C and C++ inside
  the sandbox ([Packages](https://yurtos.github.io/yurt-playground/#packages)).
- **Upload files** from your device into the browser sandbox
  ([2026.10.26](https://yurtos.github.io/yurt-playground/#playground-2026.10.26-3d32068)).
- **Desktop app** for macOS (Apple Silicon) and Debian/Ubuntu. The sandbox runs
  natively, boots in seconds and has real network access. Its image (a 55.9 MB
  download) is the slim image plus the Python set, Node.js, Datasette and the
  command-line tools; the CPython headers and static library are the
  `python-dev` package.
- **A local agent pane** that runs a model on your GPU through WebGPU, and a
  Stop button for a running cell
  ([2026.09.27](https://yurtos.github.io/yurt-playground/#playground-2026.09.27-a3198c7)).
- **Node.js 22** (in the desktop app's image, a package in the browser) and
  **Gemini CLI** (a package everywhere; it needs your own API key)
  ([2026.10.15](https://yurtos.github.io/yurt-playground/#playground-2026.10.15-230cfe2.2)).
- **Notebook Suspend/Resume.** The _suspend/resume_ notebook kernel saves the
  whole sandbox in the browser, and Resume carries on with the running cell
  where it stopped, even after a page reload
  ([2026.10.20](https://yurtos.github.io/yurt-playground/#playground-2026.10.20-22366ef)).
- **"Download home"** saves your home directory from the browser sandbox to your
  device.
- **Save, and continue next time.** _Save_ keeps the machine in the browser, and
  the start screen offers _Continue_. Under _More_, _Save to a file_ writes the
  sandbox's files and installed packages to a file on your device; _Open a saved
  file_ brings them back, in place of the running sandbox, in the browser and on
  the playground release that saved the file
  ([2026.11.24](https://yurtos.github.io/yurt-playground/#playground-2026.11.24-d1b6f29)).
- **Kernel fixes in most trains**; the latest kernel (0.0.24,
  [2026.12.10](https://yurtos.github.io/yurt-playground/#playground-2026.12.10-e7aee5a))
  keeps the sandbox's clocks right across a saved sandbox and a notebook resume.

## Next

What is planned next, from the playground's tracked work. Not started yet unless
it says so.

- **Files that survive a reload.** Durable storage for the browser sandbox, so a
  reload does not lose your work
  ([#81](https://github.com/YurtOS/yurt-playground/issues/81)). Until then,
  _Save_ keeps the machine for the next visit, on the same playground release.
- **Network on the iPad's Notebook page.** With _Network_ on, the Notebook page
  crashes the tab on an iPad
  ([#392](https://github.com/YurtOS/yurt-playground/issues/392)).
- **A tighter network relay.** Hardening of the relay that the sandbox's
  connections go through when _Network_ is on
  ([#389](https://github.com/YurtOS/yurt-playground/issues/389)).
- **Faster processes and pipes in the browser.** Work that starts many processes
  or moves data through pipes runs about 3x slower in the tab than natively.
- **Large programs in the tab.** Running a program image larger than about 256
  MiB, and keeping the tab's compiled-program cache within bounds.
- **Memory shared between processes in the browser**, as `MAP_SHARED` gives on
  Linux.
- **Faster x86-64 programs.** `yurtos-x86` runs x86-64 Linux programs by
  emulating the CPU; its interpreter and `vfork` are being made faster.

## Later

Bigger directions. Each needs design work, and the order is not fixed.

- **Notebook persistence.** Suspend/Resume already keeps a notebook's sandbox in
  the browser; the direction is notebooks and their files that you can close and
  come back to as a matter of course.
- **Open files from your device.** Beyond a one-off upload: opening a file or
  folder from your device in the sandbox and saving changes back. Being
  explored.
- **Go on iPad, and faster Go in the browser.** Go runs on Yurt as an ordinary
  Linux program, using a port that builds on upstream Go's
  [wasm32 work](https://github.com/golang/go/issues/63131), which is not merged
  upstream yet. The `go` package runs in the browser tab and in a desktop
  sandbox, on one thread. It is large (a 59.4 MB download, held entirely in the
  tab's memory), so it stays an opt-in install rather than part of the image,
  and the first `go build` in the tab is slow. On iPad it is over the 16 MiB
  install limit today, and the per-tab process and memory limits are a further
  question, since `go build` starts several compiler and linker processes.
- **More of the playground on tablets and phones.** iPad and iPhone browsers
  limit the processes and memory one tab can use, which is why a long shell
  session can still run out of memory
  ([#200](https://github.com/YurtOS/yurt-playground/issues/200)). Tablets and
  phones now run the Notebook and JupyterLab from the desktop's snapshot, in a
  sandbox of their own beside a 1 GiB kernel, but not Jupyter on the home page
  next to the shell. The goal is both.
- **Ctrl-C for CPU-bound Python.** Ctrl-C and `kill -INT` reaching a Python
  program that is busy computing, so `KeyboardInterrupt` works.
- **A faster JavaScript engine (experimental).** Node on Yurt runs
  SpiderMonkey's interpreter today. A JIT that compiles hot JavaScript to
  WebAssembly inside the sandbox is being measured; it is not in the image and
  stays off by default.
- **More demos**, for example a web server inside the sandbox with an in-page
  preview ([#168](https://github.com/YurtOS/yurt-playground/issues/168)) and
  compiling and running a program inside the sandbox
  ([#172](https://github.com/YurtOS/yurt-playground/issues/172)). The
  [open issues](https://github.com/YurtOS/yurt-playground/issues) list others.

## Known limits today

- **The browser sandbox's network is off until you turn it on.** The page
  fetches packages for `pkg` either way, from the package repository only. With
  _Network_ off, `pip install` and other downloads from inside the sandbox fail;
  with it on, they go out through Yurt's relay, only to ports 80, 443 and 9418
  at public addresses ([known limits](KNOWN_LIMITS.md)).
- **Installed packages in the browser are lost on reload**, like every other
  file there ([#81](https://github.com/YurtOS/yurt-playground/issues/81)),
  except the Python set: it comes back with the snapshot, or, when the page
  boots the slim image, from the layer the browser kept of its first install. A
  tablet or phone refuses installs whose downloads add up to more than 16 MiB,
  since one tab there has much less memory
  ([#200](https://github.com/YurtOS/yurt-playground/issues/200)).
- **Files in the browser are kept in memory only.** A page reload starts a fresh
  sandbox and loses everything you wrote, except a sandbox you saved with _Save
  sandbox_, by the suspend/resume notebook or by the snapshot demo. Use
  "Download home" to keep your files.
- **On the desktop**, the root filesystem is also held in memory, and changes to
  it are written to disk at sync points (an explicit `sync`, or when the sandbox
  stops). Host folders you mount are on disk directly.
- **Tablets and phones run the shell and Python** on the home page, with no
  Jupyter there, and an agent whose model runs on OpenRouter. Their Notebook and
  JupyterLab pages restore the desktop's snapshot in a sandbox of their own.
- **Go is a package, not part of the image.** Go programs run on one thread, and
  signals reach them only between system calls; in the browser the first
  `go build` takes about 17 minutes.
- **Gemini CLI is slow to start the first time in the browser**, after it is
  installed; it starts faster in the desktop app.
- **The first visit downloads a lot**: a 70.3 MB snapshot with Python and
  Jupyter on a desktop, and a 52.1 MB snapshot with Python on a tablet or
  phone's home page, each plus the kernel (13.4 MB as a file). A later visit
  takes them from the browser's cache.

## How it ships

The playground ships as **trains**, often several a week. A train releases the
kernel, the images, the desktop app and the `yurt` CLI together under one name,
`playground-YYYY.MM.DD-<kernel commit>`, with a `.N` suffix when that name is
already taken; any of them may be unchanged from the previous train. Packages
are released on their own, outside trains
([Packages](https://yurtos.github.io/yurt-playground/#packages)). A train goes
live on the site when it is released.

Each train's notes, including what is not in it and its known issues, are at
<https://yurtos.github.io/yurt-playground/>. Bugs and requests are welcome as
[issues](https://github.com/YurtOS/yurt-playground/issues) in this repository.
