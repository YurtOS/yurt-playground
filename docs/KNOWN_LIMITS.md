# Known limits

_Checked on @@CHECK_DATE@@ against train `@@TRAIN@@` (the one
`artifacts/pins.json` names) and the live page._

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
- **Python native extensions are not loaded at run time yet.** NumPy and pyzmq
  work because the Python set is built with them.
- **`pkg` needs root.** Every `pkg` command writes system directories, so use
  `sudo pkg …`. The sandbox's default user has a passwordless `sudo`.

## In the browser

- **Files do not survive a reload.** Every file lives in the tab's memory, so a
  reload starts a fresh sandbox, and a reload is also the only way out of a
  stuck terminal ([#81](https://github.com/YurtOS/yurt-playground/issues/81)).
  The exception is the Python set, which comes back with the snapshot. Use
  _Download home_ first to keep your home directory, or _Save sandbox_ to keep
  the whole sandbox in a file.
- **Save sandbox refuses a sandbox with an open network connection.** While a
  program in the sandbox holds a connection through Yurt's relay (Network on),
  _Save sandbox_ and the notebook's Suspend are refused and say why; close the
  connection and save again.
- **The first visit is a large download.** Measured as bytes transferred: a
  desktop browser downloads about @@DESKTOP_FIRST_VISIT_MB@@ MB (a
  @@DESKTOP_SNAPSHOT_MB@@ MB snapshot with Python and Jupyter, plus the kernel,
  @@KERNEL_WASM_MB@@ MB as a file but @@KERNEL_WIRE_MB@@ MB compressed on the
  wire), and a tablet or phone about @@TABLET_FIRST_VISIT_MB@@ MB on the home
  page (a @@TABLET_SNAPSHOT_MB@@ MB snapshot plus the kernel); a tablet's
  Notebook and JupyterLab pages restore the desktop snapshot instead. Go's
  environment (`?env=go`) downloads about @@GO_SNAPSHOT_MB@@ MB. Later visits
  load these from the browser's cache.
- **Firefox is not supported.** Use Chrome or Edge on a desktop, or Safari on a
  Mac, iPhone or iPad.
- **Tablets and phones have little memory for one tab.**
  - A phone gets no Jupyter by default: its kernel gets 512 MiB, and
    `?memory=1g` raises that to what a tablet gets.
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
  terminal. Their connections then go out through Yurt's relay, only to ports
  80, 443 and 9418 at public addresses, never to your local network.
  `sudo pkg install` works either way, because the page fetches signed packages
  for it.
- **Typing while the shell starts can arrive split**
  ([#298](https://github.com/YurtOS/yurt-playground/issues/298)).

## In the desktop app and the `yurt` command line

- **macOS on Apple Silicon, or Debian and Ubuntu on x86_64 or arm64.** There is
  no build for Windows or for Intel Macs.
- **The macOS app is not notarized.** macOS blocks its first open. Allow it
  under _System Settings → Privacy & Security → Open Anyway_.
- **The install is large and needs `sudo`.** The `yurt` command line is a 177 MB
  download on macOS (207 MB `.deb` on x86_64 Linux, 179 MB on arm64), and
  `yurt pull playground` adds about 94 MB. Most of it is programs compiled ahead
  of time, so that they start fast.
- **BusyBox `wget` does not verify TLS certificates.** Python does.
- **Two pages that share one desktop kernel can disturb each other.** Two starts
  at the same time race, and restarting one page kills the other's kernel
  without notice ([#351](https://github.com/YurtOS/yurt-playground/issues/351)).
