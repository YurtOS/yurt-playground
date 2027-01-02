# Known limits

This page lists what does not work yet, in one place. Each limit names the host
it applies to and links its issue when one is public. What does work is in the
[README](../README.md#what-works-today), and what is planned is in the
[roadmap](ROADMAP.md).

## Everywhere

- **Yurt is not yet a security boundary.** Yurt is not yet a supported security
  boundary for running untrusted or hostile guest programs. The
  [threat model](THREAT_MODEL.md) says what is protected and what is not.
- **Programs must be compiled for Yurt.** Yurt implements the Linux system-call
  interface, but it runs WebAssembly. A program runs only when it has been built
  from source for Yurt, as BusyBox, CPython, git and the packages in
  [yurt-packages](https://github.com/YurtOS/yurt-packages) are. An x86-64 or
  arm64 Linux binary, or a Docker image, does not run as it is.
- **Python packages with native code need a wheel built for Yurt, or a build
  from source.** `pip` finds the ready ones by itself: `ast-serialize`,
  `bcrypt`, `cffi`, `contourpy`, `cryptography`, `httptools`, `jiter`,
  `kiwisolver`, `librt`, `markupsafe`, `matplotlib`, `msgpack`, `numpy`,
  `orjson`, `pandas`, `pillow`, `pydantic-core`, `regex`, `rpds-py`, `tiktoken`
  and `watchfiles`. For any other, install `clang` and `python-dev` and let
  `pip` build it (see the [README](../README.md#installing-more)). A build from
  source in the browser tab is untested.
- **NumPy 2.4 is the oldest that builds.** `pip install numpy` gets a ready
  wheel. A project that pins an older version, such as `numpy==2.3.2`, stops
  with `Unknown CPU`: raise the pin to 2.4 or later. 2.4.0 was built from source
  on the desktop, in about 4 minutes.
- **Pillow reads and writes PNG, GIF, BMP and uncompressed TIFF, not JPEG, WebP
  or AVIF.** Saving a matplotlib figure as one of those is an error that names
  the format; PNG, SVG and PDF work.
- **Some `ctypes` callbacks work only on the thread that made them.** Callbacks
  with common signatures work from every thread, up to a number of live ones for
  each signature. Making one past that, or with another signature, gives a
  `RuntimeWarning`; if another thread calls it, Python crashes.
- **`ctypes` needs a C function's real types.** On Linux a wrong declaration
  often goes unnoticed; here Python stops with exit code 132. Set
  `restype = None` for a function that returns nothing (the default is `int`),
  and `argtypes` for the fixed arguments of one that takes a variable number.
- **Installing packages needs root.** `sudo pkg install …`; `pkg list`, `search`
  and `info` work without it. The sandbox's default user has a passwordless
  `sudo`.

## In the browser

- **Files do not survive a reload unless you save them.** Every file lives in
  the tab's memory, so a reload starts a fresh sandbox
  ([#81](https://github.com/YurtOS/yurt-playground/issues/81)). The exception is
  the Python set, which comes back with the snapshot. Use _Save_ to keep the
  machine's files and installed packages in this browser, for _Continue_ on the
  next visit; under _More_, _Download home_ or _Save to a file_ keeps them on
  your device.
- **In Safari 26, commands can fail with "Out of memory".** It happens after
  many commands in a short time, although memory is free: a bug in Safari, which
  Safari 27 fixes. Save, then reload the page
  ([#468](https://github.com/YurtOS/yurt-playground/issues/468)).
- **Python you install yourself is slower.** The page installs a build of Python
  made for browsers with the Python set. A `python` from the Packages panel or
  `pkg install` works, but runs up to about twice as long.
- **Ctrl-C can miss a busy program that handles it itself.** C and C++ programs
  compiled with the current `clang` get it in the middle of a loop. A shell
  script with `trap`, a program in Rust, Go or Fortran, or C and C++ code
  compiled with an earlier `clang` or with `-fPIC`, goes on until you end it
  with `kill -9` from another terminal (the _+_ button). Python stops
  ([yurtos-kernel#7866](https://github.com/YurtOS/yurtos-kernel/issues/7866)).
- **Python's process pools are unreliable.** `multiprocessing.Pool` and
  `ProcessPoolExecutor` with two or more workers can hang or fail: processes in
  the tab do not share memory live, so their locks do not hold. Use
  `ThreadPoolExecutor` instead.
- **Very deep recursion inside Python's own C code ends Python.** Printing a
  list nested thousands deep, or a `__repr__` that calls itself, stops it where
  Linux raises `RecursionError`. A plain recursive function raises the error.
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
  browser. Clearing the site's data removes a machine kept in the browser.
- **The first visit is a large download.** A desktop browser downloads a 74.4 MB
  snapshot with Python and Jupyter, plus the kernel (3.3 MB compressed), and a
  tablet or phone a 57.8 MB snapshot on the home page, plus the kernel; their
  Notebook and JupyterLab pages restore the desktop snapshot instead. Go's
  environment (`?env=go`) downloads a 104.2 MB snapshot, and Rust's
  (`?env=rust`) a 190.6 MB one. Later visits load these from the browser's
  cache.
- **Rust needs a computer with memory to spare.** A tab that compiles with
  `rustc` takes about 3 GB while it links, and 3.6 GB in `cargo build`; it was
  not tried on a computer with 8 GB.
- **Rust is slow in Safari, and needs a new one.** Each build takes about 40 s
  in the engine of Safari 27.2, against 4 to 8 s in Chromium. In the engine of
  Safari 26.0, `rustc` crashes the tab. Versions between the two were not tried.
- **Tablets and phones have little memory for one tab.**
  - A phone's Notebook and JupyterLab pages were tried on an iPhone with 6 GB or
    more, not yet on one with 4 GB or less. Where the browser closes the page
    while Python starts, the next load says so. `?memory=512m` gives a phone's
    home page a smaller kernel, which leaves room for more programs
    ([#572](https://github.com/YurtOS/yurt-playground/issues/572)).
  - pandas is for a computer. Its install takes the page to about 2.5 GB in
    Safari's engine, and an iPhone closed the tab, so _Packages_ does not offer
    it there.
  - clang, and what needs it (Rust, `python-dev`), is refused on an iPhone or
    iPad: in Safari's engine, with an iPhone profile on a Mac, `clang --version`
    took the page to about 6 GB, and compiling a small C program went past 15 GB
    without finishing. In Chrome with an Android phone's profile it compiled at
    about 2.4 GB. No real phone was tried.
  - On iPad Safari, the shell-only page runs out of memory after about 28
    commands ([#200](https://github.com/YurtOS/yurt-playground/issues/200)).
  - On an iPad, the Notebook page crashes the tab when Network is on
    ([#392](https://github.com/YurtOS/yurt-playground/issues/392)).
- **Go and Rust are desktop-only.** Their environments are not offered on a
  phone or tablet.
- **The network is off until you turn it on, and narrow when it is on.**
  Programs in the sandbox have no network until you press Network above the
  terminal (or Install for pandas, which turns it on). Their connections then go
  out through Yurt's relay, only to ports 80, 443 and 9418 at public addresses,
  never to your local network. `sudo pkg install` works either way, because the
  page fetches signed packages for it. `pip install` needs Network on: with it
  off, `pip` finds nothing (`No matching distribution found`,
  [#477](https://github.com/YurtOS/yurt-playground/issues/477)).
- **Typing while the shell starts can arrive split**
  ([#298](https://github.com/YurtOS/yurt-playground/issues/298)).

## In the desktop app and the `yurt` command line

- **macOS on Apple Silicon, or Debian and Ubuntu on x86_64 or arm64.** There is
  no build for Windows or for Intel Macs.
- **On Linux, `yurt`, its Docker image and the desktop app need Linux 6.2 or
  newer**, with Landlock (`uname -r` shows the version). Ubuntu 24.04 and Debian
  13 have it. On an older one, such as Ubuntu 22.04's standard kernel or Debian
  12's, `yurt` does not start and says why.
  `YURT_UNCONFINED_RUNTIMES=1 yurt daemon start` runs it without that
  protection: code that breaks out of a sandbox can then do whatever your user
  can. The desktop app reads the same variable when it starts.
- **The macOS app is not notarized.** macOS blocks its first open. Allow it
  under _System Settings → Privacy & Security → Open Anyway_.
- **The install is large and needs `sudo`.** The `yurt` command line is a 199.5
  MB download on macOS (239.9 MB `.deb` on x86_64 Linux, 201.2 MB on arm64), and
  `yurt pull playground` adds 56 MB. Most of it is programs compiled ahead of
  time, so that they start fast. The npm package (`npx @yurtos/cli`) is smaller,
  about 40 MB, and needs no `sudo`.
- **Images and checkpoints belong to a release.** After an upgrade, run
  `yurt pull playground` again. A checkpoint restores only with the release that
  made it, and an image from before 2026-12-22 does not work with a later
  release: make them again.
- **A checkpoint of a sandbox with the `yurtos-x86` package installed cannot be
  restored.**
- **BusyBox `wget` does not verify TLS certificates.** Python does.
- **Two pages that share one desktop kernel can disturb each other.** Two starts
  at the same time race, and restarting one page kills the other's kernel
  without notice ([#351](https://github.com/YurtOS/yurt-playground/issues/351)).
