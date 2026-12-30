# Known limits

This page lists what does not work yet, in one place. Each limit names the host
it applies to and links its issue when one is public. What does work is in the
[README](../README.md#what-works-today), and what is planned is in the
[roadmap](ROADMAP.md).

## Everywhere

- **Yurt is not yet a security boundary.** Yurt is not yet a supported security
  boundary for running untrusted or hostile guest programs.
- **Programs must be compiled for Yurt.** Yurt implements the Linux system-call
  interface, but it runs WebAssembly. A program runs only when it has been built
  from source for Yurt, as BusyBox, CPython, git and the packages in
  [yurt-packages](https://github.com/YurtOS/yurt-packages) are. An x86-64 or
  arm64 Linux binary, or a Docker image, does not run as it is.
- **Python native extensions need a wheel built for Yurt, or a build from
  source.** A package's native `.so` loads at run time: in the desktop app and
  `yurt`, from a `linux_wasm32` wheel (the image carries `cffi`, `cryptography`,
  `jiter`, `markupsafe`, `msgpack`, `pydantic-core`, `regex`, `rpds-py` and
  `watchfiles` in `/usr/local/share/yurt-wheels`) or after a build from source
  with `clang` and `python-dev` installed (see the
  [README](../README.md#installing-more)); in the browser tab, from such a wheel
  uploaded with _Upload_ and installed with
  `pip install --no-deps --no-index FILE`. A build from source in the tab is
  untested. NumPy and pyzmq are built into the Python set itself.
- **Installing packages needs root.** `sudo pkg install …`; `pkg list`, `search`
  and `info` work without it. The sandbox's default user has a passwordless
  `sudo`.
- **Programs compiled inside the sandbox have two gaps.** One that starts a
  thread with `pthread_create` hangs, and C++ code needs `-fwasm-exceptions` to
  catch exceptions; without it the program aborts when it throws. Programs built
  outside with the `yurtos/yurt-sdk` image have neither.

## In the browser

- **Files do not survive a reload unless you save them.** Every file lives in
  the tab's memory, so a reload starts a fresh sandbox, and a reload is also the
  only way out of a stuck terminal
  ([#81](https://github.com/YurtOS/yurt-playground/issues/81)). The exception is
  the Python set, which comes back with the snapshot. Use _Save_ to keep the
  machine's files and installed packages in this browser, for _Continue_ on the
  next visit; under _More_, _Download home_ or _Save to a file_ keeps them on
  your device.
- **Python you install yourself is slower.** The page installs a build of Python
  made for browsers with the Python set. A `python` from the Packages panel or
  `pkg install` works, but runs up to about twice as long.
- **Ctrl-C does not stop a Python program that is busy computing.** The terminal
  stays with it until you reload.
- **Saving is refused while a network connection is open.** While a program
  holds a connection through Yurt's relay, _Save_ and the notebook's Suspend are
  refused and say why.
- **A compiled module ends Suspend until a restart.** Once Python in the Suspend
  notebook has imported a `.so` file, or tried to, Suspend is refused and says
  so. Restart the kernel to suspend again.
- **A suspended notebook is found by its name.** Rename it and it starts afresh.
  Notebooks open in one JupyterLab page share one Python. What is suspended
  there is not resumed on the Notebook page, nor the other way round: the
  notebook opens with its outputs, but Python starts afresh.
- **A saved machine opens only where it was saved.** _Continue_ opens the last
  one this browser saved, and _Open a saved file_ a file saved in the same
  browser by the same playground release; after a playground update, machines
  saved before it are refused, by name, and nothing changes. Clearing the site's
  data removes a machine kept in the browser.
- **The first visit is a large download.** A desktop browser downloads a 71.8 MB
  snapshot with Python and Jupyter, plus the kernel (3 MB compressed), and a
  tablet or phone a 53.5 MB snapshot on the home page, plus the kernel; their
  Notebook and JupyterLab pages restore the desktop snapshot instead. Go's
  environment (`?env=go`) downloads a 102.3 MB snapshot, and Rust's
  (`?env=rust`) a 180.6 MB one. Later visits load these from the browser's
  cache.
- **Rust needs a computer with memory to spare.** A tab that compiles with
  `rustc` takes about 3 GB while it links, and 3.6 GB in `cargo build`; it was
  not tried on a computer with 8 GB.
- **Tablets and phones have little memory for one tab.**
  - A phone's Notebook and JupyterLab pages were tried on an iPhone with 6 GB or
    more, not yet on one with 4 GB or less. Where the browser closes the page
    while Python starts, the next load says so. `?memory=512m` gives a phone's
    home page a smaller kernel, which leaves room for more programs
    ([#572](https://github.com/YurtOS/yurt-playground/issues/572)).
  - On a tablet or phone, an install whose downloads add up to more than 16 MiB
    is refused (256 MiB elsewhere). Even a 72 KiB install can fail with "Out of
    memory" on the tablet snapshot
    ([#270](https://github.com/YurtOS/yurt-playground/issues/270)).
  - On iPad Safari, the shell-only page runs out of memory after about 28
    commands ([#200](https://github.com/YurtOS/yurt-playground/issues/200)).
  - On an iPad, the Notebook page crashes the tab when Network is on
    ([#392](https://github.com/YurtOS/yurt-playground/issues/392)).
- **Go is desktop-only.** The Go environment is not offered on a phone or
  tablet.
- **The network is off until you turn it on, and narrow when it is on.**
  Programs in the sandbox have no network until you press Network above the
  terminal (or Install pandas, which turns it on). Their connections then go out
  through Yurt's relay, only to ports 80, 443 and 9418 at public addresses,
  never to your local network. Sites served by Cloudflare cannot be reached
  through the relay. The npm registry is one, so `npm install` does not work in
  the tab; it does in the desktop app and with `yurt`. `sudo pkg install` works
  either way, because the page fetches signed packages for it. `pip install`
  does not: with Network off it finds nothing
  (`No matching distribution found`), as the page has no wheel set of its own
  ([#477](https://github.com/YurtOS/yurt-playground/issues/477)).
- **Typing while the shell starts can arrive split**
  ([#298](https://github.com/YurtOS/yurt-playground/issues/298)).

## In the desktop app and the `yurt` command line

- **macOS on Apple Silicon, or Debian and Ubuntu on x86_64 or arm64.** There is
  no build for Windows or for Intel Macs.
- **On Linux, `yurt` and its Docker image need Linux 6.2 or newer**, with
  Landlock (`uname -r` shows the version). Ubuntu 24.04 and Debian 13 have it.
  On an older one, such as Ubuntu 22.04's standard kernel or Debian 12's, `yurt`
  does not start and says why. `YURT_UNCONFINED_RUNTIMES=1 yurt daemon start`
  runs it without that protection: code that breaks out of a sandbox could then
  reach your files. The desktop app does not need it.
- **The macOS app is not notarized.** macOS blocks its first open. Allow it
  under _System Settings → Privacy & Security → Open Anyway_.
- **The install is large and needs `sudo`.** The `yurt` command line is a 162.5
  MB download on macOS (198.5 MB `.deb` on x86_64 Linux, 163.6 MB on arm64), and
  `yurt pull playground` adds 55.9 MB. Most of it is programs compiled ahead of
  time, so that they start fast.
- **Images and checkpoints belong to a release.** After an upgrade, run
  `yurt pull playground` again. An image or a checkpoint made with a release
  before 2026-12-22 does not work with a later one: make it again.
- **A checkpoint of a sandbox with the `yurtos-x86` package installed cannot be
  restored.**
- **BusyBox `wget` does not verify TLS certificates.** Python does.
- **Two pages that share one desktop kernel can disturb each other.** Two starts
  at the same time race, and restarting one page kills the other's kernel
  without notice ([#351](https://github.com/YurtOS/yurt-playground/issues/351)).
